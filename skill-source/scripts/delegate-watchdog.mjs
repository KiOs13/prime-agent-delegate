#!/usr/bin/env node

// scripts/delegate-watchdog.mjs
//
// Pure watchdog decision and health helpers for scripts/delegate.mjs.
// Dependency-free so the unit tests in tests/test-delegate-watchdog.mjs
// can run without Prime Agent, WSL, network, or credentials.
//
// The launcher injects the real Windows process-liveness probe
// (windowsProcessAlive) and the real timers; every decision and health
// transition in this file is a pure function of its inputs.

import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

export const SCHEMA_VERSION = 1;
export const SUMMARY_SCHEMA_VERSION = 2;
export const DELEGATE_VERSION = "2.0.0";

export const STATUS = Object.freeze({
	STARTING: "starting",
	RUNNING: "running",
	RESTARTING: "restarting",
	COMPLETED: "completed",
	FAILED: "failed",
	TIMED_OUT: "timed_out",
	UNRESPONSIVE_WITH_CHANGES: "unresponsive_with_changes",
	RESTART_EXHAUSTED: "restart_exhausted",
});

export const FAILURE_KIND = Object.freeze({
	STARTUP_TIMEOUT: "startup_timeout",
	IDLE_TIMEOUT: "idle_timeout",
	EXIT_BEFORE_FIRST_EVENT: "exit_before_first_event",
	NO_CHANGE_PROGRESS: "no_change_progress",
	REPEATED_TOOL_FAILURE: "repeated_tool_failure",
	MAX_TURNS_EXHAUSTED: "max_turns_exhausted",
	RUNAWAY_TURNS: "runaway_turns",
	TOKEN_BUDGET: "token_budget_exhausted",
	STALL_NO_CHANGE: "stall_no_change",
	PROVIDER_ERROR: "provider_error",
});

const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const TASK_TYPES = new Set(["implementation", "investigation", "testing", "prototype"]);
const DELEGATION_MODES = new Set(["implement", "prototype", "investigate"]);

export function validateMetadataValue(value, { name, allowed } = {}) {
	if (value == null) return null;
	if (allowed) {
		if (!allowed.has(value)) throw new RangeError(`${name} must be one of: ${[...allowed].join(", ")}`);
		return value;
	}
	if (!ID_PATTERN.test(value)) throw new RangeError(`${name} must match [A-Za-z0-9._-]{1,128}`);
	return value;
}

export function normalizeRunMetadata(options = {}) {
	const delegationMode = validateMetadataValue(
		options.delegationMode ?? (options.autonomous ? "implement" : "investigate"),
		{ name: "--delegation-mode", allowed: DELEGATION_MODES },
	);
	const taskType = validateMetadataValue(
		options.taskType ?? (options.autonomous ? "implementation" : "investigation"),
		{ name: "--task-type", allowed: TASK_TYPES },
	);
	if (delegationMode === "implement" && (!options.autonomous || !options.requireChange)) {
		throw new RangeError("implement mode requires --autonomous --require-change");
	}
	if (delegationMode === "investigate" && options.requireChange) {
		throw new RangeError("investigate mode is incompatible with --require-change");
	}
	return {
		taskId: validateMetadataValue(options.taskId, { name: "--task-id" }),
		workPackageId: validateMetadataValue(options.workPackageId, { name: "--work-package-id" }),
		taskType,
		delegationMode,
	};
}

export function splitUtf8ByBytes(value, maxBytes) {
	if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive integer");
	const parts = [];
	let current = "";
	let currentBytes = 0;
	for (const codePoint of String(value)) {
		const bytes = Buffer.byteLength(codePoint, "utf8");
		if (bytes > maxBytes) throw new RangeError("maxBytes is smaller than one Unicode code point");
		if (current && currentBytes + bytes > maxBytes) {
			parts.push(current);
			current = "";
			currentBytes = 0;
		}
		current += codePoint;
		currentBytes += bytes;
	}
	if (current || parts.length === 0) parts.push(current);
	return parts;
}

export function parsePorcelainV1Z(value) {
	const records = String(value).split("\0");
	const paths = [];
	for (let index = 0; index < records.length; index++) {
		const record = records[index];
		if (!record) continue;
		const status = record.slice(0, 2);
		paths.push(record.slice(3).replaceAll("\\", "/"));
		if (/[RC]/.test(status)) {
			const source = records[++index];
			if (source) paths.push(source.replaceAll("\\", "/"));
		}
	}
	return [...new Set(paths)];
}

// Provider retry events carry the failure text inside errorMessage/finalError.
// Keep a short, stable preview so summaries can attribute provider faults.
function protocolErrorText(value) {
	if (typeof value !== "string" || value.trim() === "") return null;
	return value.replace(/\s+/g, " ").trim().slice(0, 500);
}

export function createProtocolState() {
	return {
		sessionCount: 0,
		sessionVersion: null,
		agentStartCount: 0,
		agentEndCount: 0,
		openTurns: 0,
		turnStartCount: 0,
		turnEndCount: 0,
		openToolCalls: new Set(),
		duplicateToolStarts: 0,
		unmatchedToolEnds: 0,
		malformedLines: 0,
		lastEventType: null,
		autoRetryStarts: 0,
		autoRetryEnds: 0,
		autoRetryFailures: 0,
		autoRetryMaxAttempts: 0,
		lastAutoRetryEndSuccess: null,
		providerErrorText: null,
		assistantStreamError: null,
		compactionCount: 0,
	};
}

export function recordProtocolEvent(state, event) {
	state.lastEventType = event?.type ?? state.lastEventType;
	// Prime Agent 0.10 RPC ends a failed provider stream with exit 0 and a
	// balanced message stream; the final assistant stopReason carries the error.
	if (event?.type === "message_end" || event?.type === "turn_end") {
		const message = event.message;
		if (message?.role === "assistant") {
			const errorText = protocolErrorText(message.errorMessage);
			if (message.stopReason === "error" || errorText) {
				state.assistantStreamError = errorText ?? `provider stream ended with stopReason=${message.stopReason ?? "error"}`;
			} else {
				state.assistantStreamError = null;
			}
		}
	}
	switch (event?.type) {
		case "session":
			state.sessionCount++;
			state.sessionVersion ??= event.version ?? null;
			break;
		case "auto_retry_start":
			state.autoRetryStarts++;
			state.autoRetryMaxAttempts = Math.max(state.autoRetryMaxAttempts, Number(event.maxAttempts) || 0);
			state.providerErrorText ??= protocolErrorText(event.errorMessage);
			break;
		case "auto_retry_end":
			state.autoRetryEnds++;
			state.lastAutoRetryEndSuccess = event.success !== false;
			if (event.success === false) {
				state.autoRetryFailures++;
				state.providerErrorText ??= protocolErrorText(event.finalError);
			}
			break;
		case "compaction_start":
		case "compaction_end":
			state.compactionCount++;
			break;
		case "agent_start":
			state.agentStartCount++;
			break;
		case "agent_end":
			state.agentEndCount++;
			break;
		case "turn_start":
			state.turnStartCount++;
			state.openTurns++;
			break;
		case "turn_end":
			state.turnEndCount++;
			state.openTurns--;
			break;
		case "tool_execution_start":
			if (!event.toolCallId || state.openToolCalls.has(event.toolCallId)) state.duplicateToolStarts++;
			else state.openToolCalls.add(event.toolCallId);
			break;
		case "tool_execution_end":
			if (!event.toolCallId || !state.openToolCalls.delete(event.toolCallId)) state.unmatchedToolEnds++;
			break;
	}
	return state;
}

export function recordProtocolParseError(state) {
	state.malformedLines++;
	return state;
}

// A session may legitimately run several agent cycles: provider auto-retry,
// context compaction and autonomous continuations all close an agent cycle and
// open a new one. Balance is what matters, not "exactly one".
export function evaluateProtocol(state) {
	const incompleteReasons = [];
	if (state.sessionCount < 1) incompleteReasons.push("no_session");
	if (state.agentStartCount < 1) incompleteReasons.push("no_agent_start");
	if (state.agentEndCount !== state.agentStartCount) incompleteReasons.push("unbalanced_agent_cycles");
	if (state.openTurns !== 0 || state.turnStartCount !== state.turnEndCount) incompleteReasons.push("unbalanced_turns");
	if (state.openToolCalls.size > 0) incompleteReasons.push("open_tool_calls");
	if (state.duplicateToolStarts > 0) incompleteReasons.push("duplicate_tool_starts");
	if (state.unmatchedToolEnds > 0) incompleteReasons.push("unmatched_tool_ends");
	if (state.malformedLines > 0) incompleteReasons.push("malformed_lines");
	return {
		complete: incompleteReasons.length === 0,
		incompleteReasons,
		agentCycles: state.agentEndCount,
		sessionCount: state.sessionCount,
		sessionVersion: state.sessionVersion,
		agentStartCount: state.agentStartCount,
		agentEndCount: state.agentEndCount,
		turnStartCount: state.turnStartCount,
		turnEndCount: state.turnEndCount,
		openTurnCount: state.openTurns,
		openToolCallCount: state.openToolCalls.size,
		duplicateToolStarts: state.duplicateToolStarts,
		unmatchedToolEnds: state.unmatchedToolEnds,
		malformedLines: state.malformedLines,
		lastEventType: state.lastEventType ?? null,
		autoRetryStartCount: state.autoRetryStarts ?? 0,
		autoRetryEndCount: state.autoRetryEnds ?? 0,
		autoRetryFailureCount: state.autoRetryFailures ?? 0,
		autoRetryMaxAttempts: state.autoRetryMaxAttempts ?? 0,
		compactionCount: state.compactionCount ?? 0,
		lastAutoRetryEndSuccess: state.lastAutoRetryEndSuccess ?? null,
		providerErrorText: state.providerErrorText ?? null,
		assistantStreamError: state.assistantStreamError ?? null,
	};
}

// Terminal provider-retry evidence: the runtime gave up after exhausting its own
// retry budget, so the failure belongs to the provider, not to the worker.
// Requires the LAST retry to have failed: a run that retried and then recovered
// must stay attributed to the worker's own outcome.
// Prime Agent 0.10 RPC can also exit 0 after a failed provider stream without
// auto_retry events; the final assistant stopReason still records that fault.
export function providerFailureEvidence(protocol) {
	if (!protocol || typeof protocol !== "object") return null;
	const retriesExhausted = Number(protocol.autoRetryFailureCount ?? 0) >= 1 && protocol.lastAutoRetryEndSuccess === false;
	const streamError = typeof protocol.assistantStreamError === "string" && protocol.assistantStreamError.trim() !== "";
	if (!retriesExhausted && !streamError) return null;
	return {
		reason: "provider_error",
		detail: protocol.providerErrorText ?? protocol.assistantStreamError ?? "provider retries exhausted",
		retryAttempts: Number(protocol.autoRetryStartCount ?? 0),
		maxAttempts: Number(protocol.autoRetryMaxAttempts ?? 0),
		compactionCount: Number(protocol.compactionCount ?? 0),
	};
}

// Sum model usage from a Prime turn_end/message payload. Returns null when the
// payload carries no usable usage block.
export function extractUsageTokens(value) {
	const usage = value?.usage ?? value?.message?.usage ?? null;
	if (!usage || typeof usage !== "object") return null;
	const num = (key) => (Number.isFinite(Number(usage[key])) ? Number(usage[key]) : 0);
	const total = num("totalTokens") || (num("input") + num("output") + num("cacheRead") + num("cacheWrite"));
	if (total <= 0 && !Number.isFinite(Number(usage.totalTokens))) return null;
	return {
		input: num("input"),
		output: num("output"),
		cacheRead: num("cacheRead"),
		cacheWrite: num("cacheWrite"),
		totalTokens: total,
		cost: Number.isFinite(Number(usage.cost)) ? Number(usage.cost) : null,
	};
}

export function accumulateUsage(current, addition) {
	if (!addition) return current ?? null;
	const base = current ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: null };
	const next = {
		input: (base.input ?? 0) + (addition.input ?? 0),
		output: (base.output ?? 0) + (addition.output ?? 0),
		cacheRead: (base.cacheRead ?? 0) + (addition.cacheRead ?? 0),
		cacheWrite: (base.cacheWrite ?? 0) + (addition.cacheWrite ?? 0),
		totalTokens: (base.totalTokens ?? 0) + (addition.totalTokens ?? 0),
		cost: null,
	};
	if (base.cost !== null || addition.cost !== null) next.cost = (base.cost ?? 0) + (addition.cost ?? 0);
	return next;
}

function result(kind, reason, terminalStatus, failureClass, failureOwner) {
	return { kind, reason, terminalStatus, failureClass, failureOwner };
}

export const TERMINAL_STATUSES = Object.freeze([
	STATUS.COMPLETED,
	STATUS.FAILED,
	STATUS.TIMED_OUT,
	STATUS.UNRESPONSIVE_WITH_CHANGES,
	STATUS.RESTART_EXHAUSTED,
]);

export function isTerminal(status) {
	return TERMINAL_STATUSES.includes(status);
}

// Infra failures are transient conditions outside the worker's control and are
// therefore retried within the maxInfraRestarts budget. Provider faults are
// deliberately excluded: the runtime already retried them internally before
// surfacing the failure, so a delegate-level retry would only repeat the outage.
export function isInfraFailure(kind) {
	return (
		kind === FAILURE_KIND.STARTUP_TIMEOUT ||
		kind === FAILURE_KIND.IDLE_TIMEOUT ||
		kind === FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT
	);
}

// A status is "active" while a child attempt is expected to be in flight.
export function statusIsActive(status) {
	return status === STATUS.STARTING || status === STATUS.RUNNING || status === STATUS.RESTARTING;
}

// The watchdog's own view of "healthy": in-flight attempts are healthy until
// they hit a watchdog/terminal condition; a successful completion is healthy.
export function statusIsHealthy(status) {
	return statusIsActive(status) || status === STATUS.COMPLETED;
}

export function createHealth(options = {}) {
	const now = options.now ?? Date.now();
	const nowIso = new Date(now).toISOString();
	const health = {
		schemaVersion: SCHEMA_VERSION,
		status: options.status ?? STATUS.STARTING,
		healthy: true,
		active: false,
		attempt: options.attempt ?? 1,
		restartCount: options.restartCount ?? 0,
		maxInfraRestarts: options.maxInfraRestarts ?? 1,
		childPid: options.childPid ?? null,
		startedAt: options.startedAt ?? nowIso,
		attemptStartedAt: options.attemptStartedAt ?? nowIso,
		firstEventAt: options.firstEventAt ?? null,
		lastEventAt: options.lastEventAt ?? null,
		updatedAt: options.updatedAt ?? nowIso,
		eventCount: options.eventCount ?? 0,
		attemptEventCount: options.attemptEventCount ?? 0,
		attemptToolCallCount: options.attemptToolCallCount ?? 0,
		changeDetectedAt: options.changeDetectedAt ?? null,
		lastReason: options.lastReason ?? "initialized",
		processHost: options.processHost ?? "windows",
		startupGraceMs: options.startupGraceMs ?? 90000,
		idleTimeoutMs: options.idleTimeoutMs ?? 300000,
		noChangeTimeoutMs: options.noChangeTimeoutMs ?? 600000,
		noChangeMaxToolCalls: options.noChangeMaxToolCalls ?? 80,
		repeatedToolFailureLimit: options.repeatedToolFailureLimit ?? 8,
		repeatedToolFailureCount: options.repeatedToolFailureCount ?? 0,
		repeatedToolFailureTool: options.repeatedToolFailureTool ?? null,
		attemptTurnCount: options.attemptTurnCount ?? 0,
		restartDelayMs: options.restartDelayMs ?? 5000,
		overallTimeoutMs: options.overallTimeoutMs ?? 30 * 60 * 1000,
		maxTotalTokens: options.maxTotalTokens ?? null,
		totalTokens: options.totalTokens ?? 0,
		attemptTokens: options.attemptTokens ?? 0,
		lastTurnTokens: options.lastTurnTokens ?? null,
		stallToolCallsLimit: options.stallToolCallsLimit ?? 0,
		stallToolCalls: options.stallToolCalls ?? 0,
		lastWorktreeChangeAt: options.lastWorktreeChangeAt ?? null,
		providerRetryCount: options.providerRetryCount ?? 0,
		providerRetryFailureCount: options.providerRetryFailureCount ?? 0,
		providerErrorText: options.providerErrorText ?? null,
	};
	return updateHealth(health, {});
}

// Recompute derived booleans and stamp updatedAt. Pass patch.now to control
// the clock (tests) or patch.updatedAt to pin the timestamp explicitly.
export function updateHealth(health, patch = {}) {
	const now = patch.now ?? Date.now();
	const next = { ...health, ...patch };
	delete next.now;
	next.updatedAt = patch.updatedAt ?? new Date(now).toISOString();
	next.active = statusIsActive(next.status);
	next.healthy = statusIsHealthy(next.status);
	return next;
}

export function recordAttemptStart(health, { attempt, childPid, now = Date.now() } = {}) {
	const iso = new Date(now).toISOString();
	return updateHealth(health, {
		status: STATUS.STARTING,
		attempt,
		childPid,
		attemptStartedAt: iso,
		firstEventAt: null,
		lastEventAt: null,
		eventCount: health.eventCount ?? 0,
		attemptEventCount: 0,
		attemptToolCallCount: 0,
		changeDetectedAt: null,
		repeatedToolFailureCount: 0,
		repeatedToolFailureTool: null,
		attemptTurnCount: 0,
		attemptTokens: 0,
		stallToolCalls: 0,
		lastReason: "attempt_started",
		now,
	});
}

// Called for every valid parsed JSON event on stdout. eventCount is
// cumulative across attempts; attemptEventCount counts the current attempt.
export function recordValidEvent(health, { now = Date.now(), toolCall = false, turnStart = false } = {}) {
	const iso = new Date(now).toISOString();
	return updateHealth(health, {
		status: STATUS.RUNNING,
		firstEventAt: health.firstEventAt ?? iso,
		lastEventAt: iso,
		eventCount: (health.eventCount ?? 0) + 1,
		attemptEventCount: (health.attemptEventCount ?? 0) + 1,
		attemptToolCallCount: (health.attemptToolCallCount ?? 0) + (toolCall ? 1 : 0),
		attemptTurnCount: (health.attemptTurnCount ?? 0) + (turnStart ? 1 : 0),
		lastReason: "valid_event",
		now,
	});
}

// Accumulate model usage into health. totalTokens is cumulative across
// attempts; attemptTokens resets per attempt.
export function recordUsage(health, usage, { now = Date.now() } = {}) {
	if (!usage) return health;
	const next = accumulateUsage(
		{
			input: health.totalTokenInput ?? 0,
			output: health.totalTokenOutput ?? 0,
			cacheRead: health.totalTokenCacheRead ?? 0,
			cacheWrite: health.totalTokenCacheWrite ?? 0,
			totalTokens: health.totalTokens ?? 0,
			cost: health.totalCost ?? null,
		},
		usage,
	);
	return updateHealth(health, {
		totalTokens: next.totalTokens,
		totalTokenInput: next.input,
		totalTokenOutput: next.output,
		totalTokenCacheRead: next.cacheRead,
		totalTokenCacheWrite: next.cacheWrite,
		totalCost: next.cost,
		attemptTokens: (health.attemptTokens ?? 0) + (usage.totalTokens ?? 0),
		lastTurnTokens: usage.totalTokens ?? 0,
		lastReason: "usage_recorded",
		now,
	});
}

// Post-change stall tracking. Once the worker has changed the worktree, count
// tool calls that produce no further worktree change. limit < 1 disables it.
export function stepStallTracking({ stall = 0, limit = 0, toolCall = false, changed = false } = {}) {
	if (limit < 1) return { stall: 0, stop: false, reason: "disabled" };
	if (changed) return { stall: 0, stop: false, reason: "reset" };
	if (!toolCall) return { stall, stop: false, reason: "idle" };
	const next = stall + 1;
	return { stall: next, stop: next >= limit, reason: next >= limit ? "limit_reached" : "growing" };
}

export function tokenBudgetExceeded({ maxTotalTokens = null, totalTokens = 0 } = {}) {
	if (maxTotalTokens === null || maxTotalTokens === undefined) return false;
	const limit = Number(maxTotalTokens);
	if (!Number.isFinite(limit) || limit <= 0) return false;
	return Number(totalTokens) >= limit;
}

export function recordRestarting(health, { reason, restartCount, now = Date.now() } = {}) {
	return updateHealth(health, {
		status: STATUS.RESTARTING,
		lastReason: reason ?? "restarting",
		childPid: null,
		restartCount: restartCount ?? health.restartCount ?? 0,
		attemptStartedAt: new Date(now).toISOString(),
		firstEventAt: null,
		lastEventAt: null,
		attemptTokens: 0,
		stallToolCalls: 0,
		now,
	});
}

export function recordTerminal(health, { status, reason, now = Date.now() } = {}) {
	return updateHealth(health, { status, lastReason: reason ?? status, childPid: null, now });
}

// Heartbeat age in ms: last valid event, else current attempt start, else
// last write. Null when no timestamp is available or it cannot be parsed.
export function healthHeartbeatAge(health, now = Date.now()) {
	const heartbeatAt = health?.lastEventAt ?? health?.attemptStartedAt ?? health?.updatedAt;
	if (!heartbeatAt) return null;
	const ms = Date.parse(heartbeatAt);
	if (Number.isNaN(ms)) return null;
	return Math.max(0, now - ms);
}

// Classify how a child attempt ended. watchdogCondition and timedOut are set
// by the launcher's watchdog timers; everything else is derived from the exit.
export function classifyChildExit({
	exitCode,
	signal,
	attemptEventCount = 0,
	stderrPreview = "",
	watchdogCondition = null,
	timedOut = false,
	spawnFailed = false,
	protocolComplete = true,
	providerFailure = null,
} = {}) {
	if (timedOut) {
		return result("timed_out", "overall_timeout", STATUS.TIMED_OUT, "timeout", "delegate_skill");
	}
	if (watchdogCondition === FAILURE_KIND.STARTUP_TIMEOUT) {
		return result(FAILURE_KIND.STARTUP_TIMEOUT, "no_valid_event_within_startup_grace", undefined, "startup", "environment");
	}
	if (watchdogCondition === FAILURE_KIND.IDLE_TIMEOUT) {
		return result(FAILURE_KIND.IDLE_TIMEOUT, "no_valid_event_within_idle_timeout", undefined, "idle", "environment");
	}
	if (watchdogCondition === FAILURE_KIND.NO_CHANGE_PROGRESS) {
		return result("failed", FAILURE_KIND.NO_CHANGE_PROGRESS, STATUS.FAILED, "no_progress", "prime_agent");
	}
	if (watchdogCondition === FAILURE_KIND.REPEATED_TOOL_FAILURE) {
		return result("failed", FAILURE_KIND.REPEATED_TOOL_FAILURE, STATUS.FAILED, "tool_loop", "prime_agent");
	}
	if (watchdogCondition === FAILURE_KIND.MAX_TURNS_EXHAUSTED) {
		return result("failed", FAILURE_KIND.MAX_TURNS_EXHAUSTED, STATUS.FAILED, "prime_limit", "prime_agent");
	}
	if (watchdogCondition === FAILURE_KIND.RUNAWAY_TURNS) {
		return result("failed", FAILURE_KIND.RUNAWAY_TURNS, STATUS.FAILED, "provider", "provider");
	}
	if (watchdogCondition === FAILURE_KIND.TOKEN_BUDGET) {
		return result("failed", FAILURE_KIND.TOKEN_BUDGET, STATUS.FAILED, "budget", "delegate_skill");
	}
	if (watchdogCondition === FAILURE_KIND.STALL_NO_CHANGE) {
		return result("failed", FAILURE_KIND.STALL_NO_CHANGE, STATUS.FAILED, "no_progress", "prime_agent");
	}
	if (watchdogCondition === FAILURE_KIND.PROVIDER_ERROR) {
		return result("failed", FAILURE_KIND.PROVIDER_ERROR, STATUS.FAILED, "provider", "provider");
	}
	if (spawnFailed) {
		return result("config_error", "spawn_error", STATUS.FAILED, "spawn", "environment");
	}
	// The runtime exhausted its own provider retries. Attribute the failure to
	// the provider even when the process still exits zero.
	if (providerFailure) {
		// Kind stays "failed" so the existing non-restartable contract holds; the
		// reason, failureClass and failureOwner carry the provider attribution.
		return result("failed", providerFailure.reason ?? FAILURE_KIND.PROVIDER_ERROR, STATUS.FAILED, "provider", "provider");
	}
	if (exitCode === 0) {
		return protocolComplete
			? result("completed", "normal_exit", STATUS.COMPLETED, null, null)
			: result("failed", "protocol_incomplete", STATUS.FAILED, "protocol", "prime_agent");
	}
	if (signal) {
		return result("failed", `terminated_by_signal_${signal}`, STATUS.FAILED, "process", "environment");
	}
	if (attemptEventCount > 0) {
		const reason = primeFailureReason(stderrPreview) ?? "nonzero_exit_after_event";
		if (reason === "provider_rate_limited" || reason === "provider_unavailable" || reason === "provider_network_error") {
			return result("failed", reason, STATUS.FAILED, "provider", "provider");
		}
		if (reason === "task_contract_invalid") return result("failed", reason, STATUS.FAILED, "contract", "task_spec");
		if (reason === "gate_failed") return result("failed", reason, STATUS.FAILED, "gate", "project");
		if (reason?.endsWith("_exhausted") || reason === "prime_timeout") {
			return result("failed", reason, STATUS.FAILED, "prime_limit", "prime_agent");
		}
		return {
			kind: "failed",
			reason,
			terminalStatus: STATUS.FAILED,
			failureClass: "execution",
			failureOwner: "unknown",
		};
	}
	if (isKnownConfigurationError(stderrPreview)) {
		return result("config_error", "nonzero_exit_before_event_with_stderr", STATUS.FAILED, "configuration", "delegate_skill");
	}
	return result(FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT, "nonzero_exit_before_first_event", undefined, "startup", "environment");
}

export function primeFailureReason(stderrPreview) {
	if (typeof stderrPreview !== "string" || stderrPreview === "") return null;
	const text = stderrPreview.slice(-4096);
	if (/maxTurns reached/i.test(text)) return "max_turns_exhausted";
	if (/maxTokens reached/i.test(text)) return "max_tokens_exhausted";
	if (/maxContinuations reached/i.test(text)) return "max_continuations_exhausted";
	if (/timeoutMs reached/i.test(text)) return "prime_timeout";
	if (/Autonomous quality gate still failing/i.test(text)) return "gate_failed";
	if (/\b(?:invalid|malformed) task contract\b/i.test(text)) return "task_contract_invalid";
	if (/(?:HTTP\s*)?429|rate.?limit/i.test(text)) return "provider_rate_limited";
	if (/(?:HTTP\s*)?503|service unavailable/i.test(text)) return "provider_unavailable";
	if (/\b(?:ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)\b/i.test(text)) return "provider_network_error";
	return null;
}

export function shouldStopForNoChange({
	requireChange = false,
	changeDetected = false,
	elapsedMs = 0,
	timeoutMs = 600000,
	toolCallCount = 0,
	maxToolCalls = 80,
} = {}) {
	if (!requireChange || changeDetected) return false;
	return elapsedMs >= timeoutMs || toolCallCount >= maxToolCalls;
}

// Track "runaway turns": consecutive turns that consumed the full output
// token budget (stopReason "length") without any tool call and without any
// non-empty assistant text. The model keeps regenerating silently instead of
// making progress. Any productive turn resets the streak; limit < 1 disables.
export function stepRunawayTurnTracking({
	streak = 0,
	limit = 0,
	stopReason = null,
	toolCalls = 0,
	hadText = false,
	outputTokens = null,
} = {}) {
	if (limit < 1) return { streak: 0, stop: false, reason: "disabled" };
	if (stopReason !== "length" || toolCalls > 0 || hadText) return { streak: 0, stop: false, reason: "reset" };
	const nextStreak = streak + 1;
	return { streak: nextStreak, stop: nextStreak >= limit, reason: nextStreak >= limit ? "limit_reached" : "streak_growing" };
}

function stableErrorText(value) {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(stableErrorText).filter(Boolean).join(" ");
	if (!value || typeof value !== "object") return "";
	return ["text", "message", "error", "stderr", "content"]
		.map((key) => stableErrorText(value[key]))
		.filter(Boolean)
		.join(" ");
}

const INVESTIGATE_ERROR_PATTERNS = [
	/kernel has been shut down/i,
	/kernel exited unexpectedly/i,
	/forked kernel exited/i,
	/kernel.*crash/i,
	/ENOENT/i,
	/ECONNREFUSED/i,
	/ETIMEDOUT/i,
	/permission denied/i,
	/no such file or directory/i,
];

export function recordRepeatedToolFailure(state = {}, event, { investigate = false } = {}) {
	if (event?.type !== "tool_execution_end") return state;
	const status = String(event.result?.status ?? event.result?.details?.status ?? "").toLowerCase();
	const failed = event.isError === true || event.result?.isError === true || ["error", "failed", "failure"].includes(status);
	if (!failed) {
		if (!investigate) return { fingerprint: null, count: 0, toolName: null };
		// In investigate mode, also detect errors from tool result content text
		// (e.g. "Kernel has been shut down" without isError flag)
		const text = stableErrorText({
			content: event.result?.content,
			error: event.result?.error,
			message: event.result?.message,
			stderr: event.result?.stderr,
		}).replace(/\s+/g, " ").trim().slice(0, 2048);
		if (!text || !INVESTIGATE_ERROR_PATTERNS.some((re) => re.test(text))) {
			return { fingerprint: null, count: 0, toolName: null };
		}
	}
	const toolName = String(event.toolName ?? "unknown");
	const text = stableErrorText({
		content: event.result?.content,
		error: event.result?.error,
		message: event.result?.message,
		stderr: event.result?.stderr,
	}).replace(/\s+/g, " ").trim().slice(0, 2048) || "unknown_error";
	const fingerprint = `${toolName}\n${text}`;
	return {
		fingerprint,
		count: state.fingerprint === fingerprint ? (state.count ?? 0) + 1 : 1,
		toolName,
	};
}

export function buildWorkerPromptArgument({ workerPrompt } = {}) {
	if (typeof workerPrompt !== "string" || workerPrompt.trim() === "") {
		throw new Error("workerPrompt must be a non-empty string");
	}
	return workerPrompt;
}

export function isLinuxProcessRunningFromStat(stat) {
	if (typeof stat !== "string") return false;
	const closeParen = stat.lastIndexOf(")");
	if (closeParen < 0) return false;
	const state = stat.slice(closeParen + 1).trim().split(/\s+/, 1)[0];
	return state !== "" && state !== "Z" && state !== "X";
}

export function decodeCapturedOutput(value) {
	if (typeof value === "string") return value;
	if (value == null) return "";
	const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
	if (bytes.length === 0) return "";
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le").replace(/\0+$/g, "");
	let oddNulls = 0;
	for (let index = 1; index < bytes.length; index += 2) {
		if (bytes[index] === 0) oddNulls++;
	}
	if (bytes.length >= 4 && oddNulls >= Math.floor(bytes.length / 4)) {
		return bytes.toString("utf16le").replace(/^\uFEFF/, "").replace(/\0+$/g, "");
	}
	return bytes.toString("utf8");
}

export function isKnownConfigurationError(stderrPreview) {
	if (typeof stderrPreview !== "string" || stderrPreview === "") return false;
	return /(?:unknown argument|missing value for|invalid (?:argument|option|configuration)|configuration (?:error|missing)|must be an? (?:absolute|positive|integer)|listen ENOTSUP: operation not supported on socket)/i.test(stderrPreview.slice(0, 4096));
}

// Decide whether an infra failure may be retried. All four conditions must
// hold; the overall deadline is checked against restart delay + startup grace.
export function decideRestart({
	kind,
	worktreeMatchesBaseline = true,
	restartCount = 0,
	maxInfraRestarts = 1,
	now = Date.now(),
	overallDeadlineMs = Number.POSITIVE_INFINITY,
	restartDelayMs = 5000,
	startupGraceMs = 90000,
} = {}) {
	if (!isInfraFailure(kind)) {
		return { restart: false, reason: `${kind}_not_restartable` };
	}
	if (!worktreeMatchesBaseline) {
		return { restart: false, reason: "worktree_changed" };
	}
	if (restartCount >= maxInfraRestarts) {
		return { restart: false, reason: "restart_budget_exhausted" };
	}
	if (now + restartDelayMs + startupGraceMs > overallDeadlineMs) {
		return { restart: false, reason: "overall_deadline_exhausted" };
	}
	return { restart: true, reason: kind };
}

// Map an attempt outcome to the terminal health status. Returns null when the
// outcome is a permitted restart (status stays "restarting").
export function terminalStatusFor({ kind, restartDecision }) {
	if (restartDecision?.restart) return null;
	switch (kind) {
		case "completed":
			return STATUS.COMPLETED;
		case "timed_out":
			return STATUS.TIMED_OUT;
		case "failed":
		case "config_error":
			return STATUS.FAILED;
		case FAILURE_KIND.STARTUP_TIMEOUT:
		case FAILURE_KIND.IDLE_TIMEOUT:
		case FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT:
			return restartDecision?.reason === "worktree_changed"
				? STATUS.UNRESPONSIVE_WITH_CHANGES
				: STATUS.RESTART_EXHAUSTED;
		default:
			return STATUS.FAILED;
	}
}

// Evaluate a health.json snapshot for --status-dir. active reflects the real
// liveness of the recorded child PID (when the status is active); healthy adds
// heartbeat freshness against the threshold relevant to the current status.
export function evaluateHealthStatus(health, { now = Date.now(), isProcessAlive } = {}) {
	if (!health || typeof health !== "object") {
		return { healthy: false, active: false, stale: false, reason: "missing_health", exitCode: 1, status: null };
	}
	const status = health.status;
	const activeStatus = statusIsActive(status);
	const thresholdMs =
		status === STATUS.STARTING
			? Number(health.startupGraceMs) || 0
			: status === STATUS.RUNNING
				? Number(health.idleTimeoutMs) || 0
				: status === STATUS.RESTARTING
					? (Number(health.restartDelayMs) || 0) + (Number(health.startupGraceMs) || 0)
				: null;
	const heartbeatAgeMs = activeStatus ? healthHeartbeatAge(health, now) : null;
	const stale = activeStatus ? heartbeatAgeMs === null || heartbeatAgeMs > thresholdMs : false;

	let active = false;
	let pidAlive = null;
	if (activeStatus && status !== STATUS.RESTARTING) {
		const pid = health.childPid;
		if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
			pidAlive = typeof isProcessAlive === "function" ? isProcessAlive(pid) : false;
			active = pidAlive;
		}
	}

	let healthy;
	let reason;
	if (status === STATUS.COMPLETED) {
		healthy = true;
		reason = "terminal_completed";
	} else if (status === STATUS.RESTARTING) {
		healthy = !stale;
		active = !stale;
		reason = stale ? "stale_restart" : "restarting";
	} else if (isTerminal(status)) {
		healthy = false;
		reason = `terminal_${status}`;
	} else if (stale) {
		healthy = false;
		reason = "stale_heartbeat";
	} else if (!active) {
		healthy = false;
		reason = typeof health.childPid === "number" && health.childPid > 0 ? "child_pid_not_alive" : "missing_child_pid";
	} else {
		healthy = true;
		reason = "healthy";
	}

	return {
		healthy,
		active,
		stale,
		reason,
		exitCode: healthy ? 0 : 1,
		status,
		heartbeatAgeMs,
		thresholdMs,
		pidAlive,
		childPid: health.childPid,
	};
}

// Validate a CLI integer option. Throws RangeError on out-of-range or
// non-integer input so the launcher can report it as an argument error.
export function parseIntegerOption(value, { min = 1, max = Infinity, name = "value" } = {}) {
	const n = Number(value);
	if (!Number.isInteger(n) || n < min || n > max) {
		throw new RangeError(`${name} must be an integer in [${min}, ${max}]`);
	}
	return n;
}

// Atomic JSON write: write to a sibling temp file, then rename over the
// destination. Readers never observe a partially written health.json.
export function atomicWriteJson(filePath, value) {
	const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
	try {
		renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			rmSync(tmpPath, { force: true });
		} catch {
			// best effort cleanup
		}
		throw error;
	}
	return filePath;
}

// Read a health.json snapshot. Returns the parsed object or null when the
// file is missing or not valid JSON.
export function readHealth(filePath) {
	let text;
	try {
		text = readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

// Windows process-liveness probe used by the launcher (Windows side). Checks
// the exact PID via tasklist so it never sends a signal to the process.
export function windowsProcessAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	const result = spawnSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
		encoding: "utf8",
		windowsHide: true,
	});
	if (result.status !== 0) return false;
	// CSV row for a match looks like: "wsl.exe","1234","Console","1","12,345 K"
	return new RegExp(`"${pid}"`).test(result.stdout || "");
}
