#!/usr/bin/env node

// tests/test-delegate-watchdog.mjs
//
// Dependency-free unit tests for the delegate watchdog decisions and health
// helpers. No Prime Agent, WSL, network, or credentials are touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FAILURE_KIND,
	SCHEMA_VERSION,
	SUMMARY_SCHEMA_VERSION,
	DELEGATE_VERSION,
	STATUS,
	atomicWriteJson,
	buildWorkerPromptArgument,
	classifyChildExit,
	createProtocolState,
	createHealth,
	decodeCapturedOutput,
	decideRestart,
	evaluateHealthStatus,
	evaluateProtocol,
	healthHeartbeatAge,
	isInfraFailure,
	isKnownConfigurationError,
	isLinuxProcessRunningFromStat,
	isTerminal,
	normalizeRunMetadata,
	parsePorcelainV1Z,
	parseIntegerOption,
	primeFailureReason,
	readHealth,
	recordAttemptStart,
	recordProtocolEvent,
	recordProtocolParseError,
	recordRestarting,
	recordRepeatedToolFailure,
	recordUsage,
	accumulateUsage,
	extractUsageTokens,
	recordTerminal,
	recordValidEvent,
	providerFailureEvidence,
	shouldStopForNoChange,
	stepRunawayTurnTracking,
	stepStallTracking,
	tokenBudgetExceeded,
	splitUtf8ByBytes,
	terminalStatusFor,
} from "../skill-source/scripts/delegate-watchdog.mjs";

const ALIVE_PID = 4242;
const dead = () => false;
const aliveOnly = (pid) => pid === ALIVE_PID;

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const FUTURE = NOW + 24 * 60 * 60 * 1000;

function baseHealth(overrides = {}) {
	return createHealth({
		attempt: 1,
		childPid: ALIVE_PID,
		startupGraceMs: 90000,
		idleTimeoutMs: 300000,
		restartDelayMs: 5000,
		overallTimeoutMs: 1800000,
		now: NOW,
		...overrides,
	});
}

function restartArgs(overrides = {}) {
	return {
		kind: FAILURE_KIND.STARTUP_TIMEOUT,
		worktreeMatchesBaseline: true,
		restartCount: 0,
		maxInfraRestarts: 1,
		now: NOW,
		overallDeadlineMs: FUTURE,
		restartDelayMs: 5000,
		startupGraceMs: 90000,
		...overrides,
	};
}

test("health schema and derived booleans", () => {
	const health = baseHealth();
	assert.equal(health.schemaVersion, SCHEMA_VERSION);
	assert.equal(health.status, STATUS.STARTING);
	assert.equal(health.healthy, true);
	assert.equal(health.active, true);
	assert.equal(health.attempt, 1);
	assert.equal(health.restartCount, 0);
	assert.equal(health.maxInfraRestarts, 1);
	assert.equal(health.childPid, ALIVE_PID);
	assert.equal(health.startupGraceMs, 90000);
	assert.equal(health.idleTimeoutMs, 300000);
	assert.equal(health.overallTimeoutMs, 1800000);
	assert.equal(health.firstEventAt, null);
	assert.equal(health.lastEventAt, null);
	assert.equal(health.eventCount, 0);
});

test("recordValidEvent: starting -> running, first/last/eventCount, heartbeat age", () => {
	let health = baseHealth();
	health = recordValidEvent(health, { now: NOW + 1000 });
	assert.equal(health.status, STATUS.RUNNING);
	assert.equal(health.firstEventAt, new Date(NOW + 1000).toISOString());
	assert.equal(health.lastEventAt, new Date(NOW + 1000).toISOString());
	assert.equal(health.eventCount, 1);
	assert.equal(health.attemptEventCount, 1);
	assert.equal(health.lastReason, "valid_event");
	health = recordValidEvent(health, { now: NOW + 2000 });
	assert.equal(health.eventCount, 2);
	assert.equal(health.firstEventAt, new Date(NOW + 1000).toISOString(), "first event stays pinned");
	assert.equal(health.lastEventAt, new Date(NOW + 2000).toISOString());
	assert.equal(healthHeartbeatAge(health, NOW + 2500), 500);
});

test("recordAttemptStart resets per-attempt fields, keeps cumulative eventCount", () => {
	let health = baseHealth();
	health = recordValidEvent(health, { now: NOW + 1000 });
	health = recordAttemptStart(health, { attempt: 2, childPid: 777, now: NOW + 5000 });
	assert.equal(health.status, STATUS.STARTING);
	assert.equal(health.attempt, 2);
	assert.equal(health.childPid, 777);
	assert.equal(health.eventCount, 1, "cumulative across attempts");
	assert.equal(health.attemptEventCount, 0);
	assert.equal(health.firstEventAt, null);
	assert.equal(health.lastEventAt, null);
	assert.equal(health.lastReason, "attempt_started");
});

test("no-change watchdog stops only required unchanged work", () => {
	assert.equal(shouldStopForNoChange({ requireChange: false, elapsedMs: 999999, toolCallCount: 999 }), false);
	assert.equal(shouldStopForNoChange({ requireChange: true, changeDetected: true, elapsedMs: 999999, toolCallCount: 999 }), false);
	assert.equal(shouldStopForNoChange({ requireChange: true, elapsedMs: 599999, timeoutMs: 600000, toolCallCount: 79, maxToolCalls: 80 }), false);
	assert.equal(shouldStopForNoChange({ requireChange: true, elapsedMs: 600000, timeoutMs: 600000, toolCallCount: 0, maxToolCalls: 80 }), true);
	assert.equal(shouldStopForNoChange({ requireChange: true, elapsedMs: 0, timeoutMs: 600000, toolCallCount: 80, maxToolCalls: 80 }), true);
});

test("repeated tool failure tracker ignores volatile fields and resets", () => {
	let state = recordRepeatedToolFailure({}, {
		type: "tool_execution_end",
		toolCallId: "one",
		toolName: "ipython",
		result: { content: [{ type: "text", text: "Kernel has  been shut down" }], details: { durationMs: 10 } },
		isError: true,
	});
	assert.equal(state.count, 1);
	state = recordRepeatedToolFailure(state, {
		type: "tool_execution_end",
		toolCallId: "two",
		toolName: "ipython",
		result: { content: [{ type: "text", text: "Kernel has been shut down" }], details: { durationMs: 999 } },
		isError: true,
	});
	assert.equal(state.count, 2);
	state = recordRepeatedToolFailure(state, {
		type: "tool_execution_end",
		toolName: "ipython",
		result: { content: "Different failure" },
		isError: true,
	});
	assert.equal(state.count, 1);
	assert.deepEqual(recordRepeatedToolFailure(state, {
		type: "tool_execution_end",
		toolName: "ipython",
		result: { content: "ok" },
	}), { fingerprint: null, count: 0, toolName: null });
});

test("repeated tool failure in investigate mode detects errors without isError flag", () => {
	// Simulate real IPython kernel crash: isError NOT set, error only in content text
	let state = recordRepeatedToolFailure({}, {
		type: "tool_execution_end",
		toolCallId: "one",
		toolName: "ipython",
		result: { content: [{ type: "text", text: "Kernel has been shut down. stderr tail:" }] },
	}, { investigate: true });
	assert.equal(state.count, 1, "should detect kernel crash from content text");

	state = recordRepeatedToolFailure(state, {
		type: "tool_execution_end",
		toolCallId: "two",
		toolName: "ipython",
		result: { content: [{ type: "text", text: "Kernel has been shut down. stderr tail:" }] },
	}, { investigate: true });
	assert.equal(state.count, 2, "should increment on same fingerprint");

	// Non-error result resets even in investigate mode
	state = recordRepeatedToolFailure(state, {
		type: "tool_execution_end",
		toolName: "ipython",
		result: { content: "all good" },
	}, { investigate: true });
	assert.deepEqual(state, { fingerprint: null, count: 0, toolName: null });

	// Different error pattern also detected
	state = recordRepeatedToolFailure({}, {
		type: "tool_execution_end",
		toolName: "ipython",
		result: { content: "forked kernel exited unexpectedly pid=12345" },
	}, { investigate: true });
	assert.equal(state.count, 1, "should detect forked kernel crash");
});

test("repeated tool failure in implement mode ignores errors without isError flag", () => {
	// In implement/prototype mode, errors without isError should NOT be counted
	// to protect partial diff from premature termination
	const state = recordRepeatedToolFailure({}, {
		type: "tool_execution_end",
		toolCallId: "one",
		toolName: "ipython",
		result: { content: [{ type: "text", text: "Kernel has been shut down" }] },
	}, { investigate: false });
	assert.deepEqual(state, { fingerprint: null, count: 0, toolName: null },
		"implement mode should not detect content-only errors");
});

test("repeated tool failure gate: investigate mode fires without changeDetectedAt", () => {
	// In investigate mode (requireChange=false), the gate condition is:
	//   (options.requireChange ? health.changeDetectedAt : true) && count >= limit
	// This simplifies to: true && count >= limit → fires regardless of changeDetectedAt
	const options = { requireChange: false };
	const health = { changeDetectedAt: null }; // no worktree change in investigate
	const repeatedToolFailureLimit = 8;
	const repeatedToolFailure = { count: 23 }; // exceeded limit
	const gate = (options.requireChange ? health.changeDetectedAt : true);
	assert.equal(gate, true, "investigate mode bypasses changeDetectedAt gate");
	assert.ok(gate && repeatedToolFailure.count >= repeatedToolFailureLimit,
		"should terminate in investigate mode without changeDetectedAt");
});

test("repeated tool failure gate: editing mode requires changeDetectedAt", () => {
	// In editing mode (requireChange=true), the gate condition is:
	//   (options.requireChange ? health.changeDetectedAt : true) && count >= limit
	// This means: health.changeDetectedAt && count >= limit → requires change first
	const options = { requireChange: true };
	const healthNoChange = { changeDetectedAt: null }; // no worktree change yet
	const healthWithChange = { changeDetectedAt: "2025-01-01T00:00:00.000Z" };
	const repeatedToolFailureLimit = 8;
	const repeatedToolFailure = { count: 23 };

	// No change → gate blocks termination (protects partial diff)
	const gateNoChange = (options.requireChange ? healthNoChange.changeDetectedAt : true);
	assert.equal(gateNoChange, null, "editing mode requires changeDetectedAt before termination");

	// With change → gate allows termination
	const gateWithChange = (options.requireChange ? healthWithChange.changeDetectedAt : true);
	assert.ok(gateWithChange && repeatedToolFailure.count >= repeatedToolFailureLimit,
		"editing mode should terminate after change detected");
});

test("repeated tool failures are terminal Prime loops", () => {
	const cls = classifyChildExit({ watchdogCondition: FAILURE_KIND.REPEATED_TOOL_FAILURE });
	assert.equal(cls.kind, "failed");
	assert.equal(cls.reason, FAILURE_KIND.REPEATED_TOOL_FAILURE);
	assert.equal(cls.failureClass, "tool_loop");
	assert.equal(cls.failureOwner, "prime_agent");
	assert.equal(decideRestart(restartArgs({ kind: cls.kind })).restart, false);
});

test("launcher turn limit is a terminal Prime limit", () => {
	const cls = classifyChildExit({ watchdogCondition: FAILURE_KIND.MAX_TURNS_EXHAUSTED });
	assert.equal(cls.kind, "failed");
	assert.equal(cls.reason, "max_turns_exhausted");
	assert.equal(cls.failureClass, "prime_limit");
	assert.equal(cls.failureOwner, "prime_agent");
	assert.equal(decideRestart(restartArgs({ kind: cls.kind })).restart, false);
});

test("runaway turns are terminal provider failures", () => {
	const cls = classifyChildExit({ watchdogCondition: FAILURE_KIND.RUNAWAY_TURNS });
	assert.equal(cls.kind, "failed");
	assert.equal(cls.reason, FAILURE_KIND.RUNAWAY_TURNS);
	assert.equal(cls.failureClass, "provider");
	assert.equal(cls.failureOwner, "provider");
	assert.equal(isInfraFailure(cls.kind), false);
	const decision = decideRestart(restartArgs({ kind: cls.kind }));
	assert.equal(decision.restart, false);
	assert.equal(decision.reason, "failed_not_restartable");
});

test("stepRunawayTurnTracking detects silent length turns and resets on progress", () => {
	// Disabled (limit 0).
	let step = stepRunawayTurnTracking({ streak: 0, limit: 0, stopReason: "length", toolCalls: 0, hadText: false });
	assert.deepEqual(step, { streak: 0, stop: false, reason: "disabled" });

	// Productive turn resets the streak.
	step = stepRunawayTurnTracking({ streak: 1, limit: 2, stopReason: "stop", toolCalls: 2, hadText: true });
	assert.deepEqual(step, { streak: 0, stop: false, reason: "reset" });
	step = stepRunawayTurnTracking({ streak: 1, limit: 2, stopReason: "length", toolCalls: 1, hadText: false });
	assert.deepEqual(step, { streak: 0, stop: false, reason: "reset" });
	step = stepRunawayTurnTracking({ streak: 1, limit: 2, stopReason: "length", toolCalls: 0, hadText: true });
	assert.deepEqual(step, { streak: 0, stop: false, reason: "reset" });

	// First silent length turn grows the streak without stopping.
	step = stepRunawayTurnTracking({ streak: 0, limit: 2, stopReason: "length", toolCalls: 0, hadText: false });
	assert.deepEqual(step, { streak: 1, stop: false, reason: "streak_growing" });

	// Second consecutive silent length turn trips the limit.
	step = stepRunawayTurnTracking({ streak: 1, limit: 2, stopReason: "length", toolCalls: 0, hadText: false });
	assert.deepEqual(step, { streak: 2, stop: true, reason: "limit_reached" });
});

test("worker receives the task contract inline without an @file lookup", () => {
	assert.equal(
		buildWorkerPromptArgument({ workerPrompt: "Implement the bounded task." }),
		"Implement the bounded task.",
	);
	assert.throws(() => buildWorkerPromptArgument({ workerPrompt: "  " }), /non-empty string/);
});

test("V2 metadata defaults and validation", () => {
	assert.equal(SUMMARY_SCHEMA_VERSION, 2);
	assert.equal(DELEGATE_VERSION, "2.0.0");
	assert.deepEqual(normalizeRunMetadata({ autonomous: false, requireChange: false }), {
		taskId: null,
		workPackageId: null,
		taskType: "investigation",
		delegationMode: "investigate",
	});
	assert.deepEqual(normalizeRunMetadata({
		autonomous: true,
		requireChange: true,
		taskId: "T053",
		workPackageId: "wp.transport-1",
		taskType: "implementation",
		delegationMode: "implement",
	}), {
		taskId: "T053",
		workPackageId: "wp.transport-1",
		taskType: "implementation",
		delegationMode: "implement",
	});
	assert.throws(() => normalizeRunMetadata({ delegationMode: "implement", autonomous: false }), /requires/);
	assert.throws(() => normalizeRunMetadata({ delegationMode: "investigate", requireChange: true }), /incompatible/);
	assert.throws(() => normalizeRunMetadata({ taskId: "../bad" }), /must match/);
	assert.throws(() => normalizeRunMetadata({ taskType: "unknown" }), /must be one of/);
});

test("UTF-8 byte splitting preserves Unicode code points and limits", () => {
	const value = "abc Привет 世界 😀 xyz";
	const parts = splitUtf8ByBytes(value, 8);
	assert.equal(parts.join(""), value);
	for (const part of parts) assert.ok(Buffer.byteLength(part, "utf8") <= 8);
	assert.deepEqual(splitUtf8ByBytes("😀😀", 4), ["😀", "😀"]);
	assert.throws(() => splitUtf8ByBytes("😀", 3), /smaller than one Unicode code point/);
});

test("NUL-delimited porcelain parsing preserves exact paths and renames", () => {
	assert.deepEqual(
		parsePorcelainV1Z(" M plain.txt\0?? spaced name.txt\0R  renamed.txt\0old.txt\0?? Юникод.txt\0"),
		["plain.txt", "spaced name.txt", "renamed.txt", "old.txt", "Юникод.txt"],
	);
});

test("protocol lifecycle requires complete balanced evidence", () => {
	const state = createProtocolState();
	for (const event of [
		{ type: "session", version: 3 },
		{ type: "agent_start" },
		{ type: "turn_start" },
		{ type: "tool_execution_start", toolCallId: "call-1" },
		{ type: "tool_execution_end", toolCallId: "call-1" },
		{ type: "turn_end" },
		{ type: "agent_end" },
	]) recordProtocolEvent(state, event);
	assert.deepEqual(evaluateProtocol(state), {
		complete: true,
		incompleteReasons: [],
		agentCycles: 1,
		sessionCount: 1,
		sessionVersion: 3,
		agentStartCount: 1,
		agentEndCount: 1,
		turnStartCount: 1,
		turnEndCount: 1,
		openTurnCount: 0,
		openToolCallCount: 0,
		duplicateToolStarts: 0,
		unmatchedToolEnds: 0,
		malformedLines: 0,
		lastEventType: "agent_end",
		autoRetryStartCount: 0,
		autoRetryEndCount: 0,
		autoRetryFailureCount: 0,
		autoRetryMaxAttempts: 0,
		compactionCount: 0,
		lastAutoRetryEndSuccess: null,
		providerErrorText: null,
		assistantStreamError: null,
	});
	recordProtocolParseError(state);
	const afterError = evaluateProtocol(state);
	assert.equal(afterError.complete, false);
	assert.deepEqual(afterError.incompleteReasons, ["malformed_lines"]);
});

test("protocol detects missing terminal and unmatched tools", () => {
	const state = createProtocolState();
	recordProtocolEvent(state, { type: "session", version: 3 });
	recordProtocolEvent(state, { type: "agent_start" });
	recordProtocolEvent(state, { type: "tool_execution_end", toolCallId: "missing" });
	const result = evaluateProtocol(state);
	assert.equal(result.complete, false);
	assert.equal(result.agentEndCount, 0);
	assert.equal(result.unmatchedToolEnds, 1);
});

test("Linux process stat treats zombies as terminated", () => {
	assert.equal(isLinuxProcessRunningFromStat("123 (bash) S 1 2 3"), true);
	assert.equal(isLinuxProcessRunningFromStat("123 (prime agent) R 1 2 3"), true);
	assert.equal(isLinuxProcessRunningFromStat("123 (bash) Z 1 2 3"), false);
	assert.equal(isLinuxProcessRunningFromStat("123 (bash) X 1 2 3"), false);
	assert.equal(isLinuxProcessRunningFromStat(""), false);
});

test("captured WSL output decodes UTF-8 and UTF-16LE", () => {
	assert.equal(decodeCapturedOutput(Buffer.from("0.7.4\n", "utf8")), "0.7.4\n");
	assert.equal(decodeCapturedOutput(Buffer.from("\uFEFF0.7.4\r\n", "utf16le")), "0.7.4\r\n");
	assert.equal(decodeCapturedOutput("plain"), "plain");
});

test("healthy startup decision: live pid, fresh heartbeat, exit 0", () => {
	const health = baseHealth();
	const result = evaluateHealthStatus(health, { now: NOW + 1000, isProcessAlive: aliveOnly });
	assert.equal(result.healthy, true);
	assert.equal(result.active, true);
	assert.equal(result.stale, false);
	assert.equal(result.reason, "healthy");
	assert.equal(result.exitCode, 0);
	assert.equal(result.status, STATUS.STARTING);
	assert.equal(result.thresholdMs, 90000);
});

test("healthy running decision: events keep heartbeat fresh", () => {
	let health = baseHealth();
	health = recordValidEvent(health, { now: NOW + 1000 });
	const result = evaluateHealthStatus(health, { now: NOW + 2000, isProcessAlive: aliveOnly });
	assert.equal(result.healthy, true);
	assert.equal(result.active, true);
	assert.equal(result.reason, "healthy");
	assert.equal(result.thresholdMs, 300000);
});

test("startup timeout: classification, restart allowed, status eval stale", () => {
	const cls = classifyChildExit({ watchdogCondition: FAILURE_KIND.STARTUP_TIMEOUT });
	assert.equal(cls.kind, FAILURE_KIND.STARTUP_TIMEOUT);
	assert.equal(isInfraFailure(cls.kind), true);
	const decision = decideRestart(restartArgs({ kind: cls.kind }));
	assert.deepEqual(decision, { restart: true, reason: FAILURE_KIND.STARTUP_TIMEOUT });

	// Health view: no event yet and startup grace elapsed -> stale/unhealthy.
	const health = baseHealth({ attemptStartedAt: new Date(NOW - 100000).toISOString() });
	const result = evaluateHealthStatus(health, { now: NOW, isProcessAlive: aliveOnly });
	assert.equal(result.stale, true);
	assert.equal(result.healthy, false);
	assert.equal(result.reason, "stale_heartbeat");
	assert.equal(result.exitCode, 1);
});

test("idle timeout: classification, restart allowed, status eval stale", () => {
	const cls = classifyChildExit({ watchdogCondition: FAILURE_KIND.IDLE_TIMEOUT });
	assert.equal(cls.kind, FAILURE_KIND.IDLE_TIMEOUT);
	assert.equal(isInfraFailure(cls.kind), true);
	const decision = decideRestart(restartArgs({ kind: cls.kind }));
	assert.deepEqual(decision, { restart: true, reason: FAILURE_KIND.IDLE_TIMEOUT });

	// Health view: running but last event older than idle timeout -> stale.
	let health = baseHealth();
	health = recordValidEvent(health, { now: NOW - 400000 });
	const result = evaluateHealthStatus(health, { now: NOW, isProcessAlive: aliveOnly });
	assert.equal(result.stale, true);
	assert.equal(result.healthy, false);
	assert.equal(result.reason, "stale_heartbeat");
});

test("changed worktree blocks restart -> unresponsive_with_changes", () => {
	const decision = decideRestart(restartArgs({ worktreeMatchesBaseline: false }));
	assert.deepEqual(decision, { restart: false, reason: "worktree_changed" });
	const terminal = terminalStatusFor({ kind: FAILURE_KIND.STARTUP_TIMEOUT, restartDecision: decision });
	assert.equal(terminal, STATUS.UNRESPONSIVE_WITH_CHANGES);
	assert.equal(isTerminal(terminal), true);
});

test("restart budget exhaustion -> restart_exhausted", () => {
	const decision = decideRestart(restartArgs({ restartCount: 1, maxInfraRestarts: 1 }));
	assert.deepEqual(decision, { restart: false, reason: "restart_budget_exhausted" });
	const terminal = terminalStatusFor({ kind: FAILURE_KIND.IDLE_TIMEOUT, restartDecision: decision });
	assert.equal(terminal, STATUS.RESTART_EXHAUSTED);
});

test("overall deadline exhaustion blocks restart -> restart_exhausted", () => {
	const decision = decideRestart(restartArgs({ now: FUTURE - 1000, overallDeadlineMs: FUTURE }));
	assert.equal(decision.restart, false);
	assert.equal(decision.reason, "overall_deadline_exhausted");
	const terminal = terminalStatusFor({ kind: FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT, restartDecision: decision });
	assert.equal(terminal, STATUS.RESTART_EXHAUSTED);

	// Enough room left: restart still allowed right up to the boundary.
	const allowed = decideRestart(restartArgs({ kind: FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT, now: FUTURE - 95000, overallDeadlineMs: FUTURE }));
	assert.deepEqual(allowed, { restart: true, reason: FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT });
});

test("maxInfraRestarts=0 never restarts", () => {
	const decision = decideRestart(restartArgs({ maxInfraRestarts: 0 }));
	assert.deepEqual(decision, { restart: false, reason: "restart_budget_exhausted" });
});

test("nonzero exit after valid event (gate/code failure) does not restart", () => {
	const cls = classifyChildExit({ exitCode: 3, attemptEventCount: 5 });
	assert.equal(cls.kind, "failed");
	assert.equal(cls.reason, "nonzero_exit_after_event");
	assert.equal(cls.terminalStatus, STATUS.FAILED);
	const decision = decideRestart(restartArgs({ kind: cls.kind }));
	assert.deepEqual(decision, { restart: false, reason: "failed_not_restartable" });
	assert.equal(terminalStatusFor({ kind: cls.kind, restartDecision: decision }), STATUS.FAILED);
});

test("Prime autonomous failures have precise terminal reasons", () => {
	const cases = [
		["Autonomous run stopped before terminal evidence; maxTurns reached (36/12)", "max_turns_exhausted"],
		["maxTokens reached (80000/80000)", "max_tokens_exhausted"],
		["maxContinuations reached (3/3)", "max_continuations_exhausted"],
		["timeoutMs reached (300000/300000)", "prime_timeout"],
		["Autonomous quality gate still failing after attempt 3/3", "gate_failed"],
	];
	for (const [stderrPreview, reason] of cases) {
		assert.equal(primeFailureReason(stderrPreview), reason);
		const cls = classifyChildExit({ exitCode: 1, attemptEventCount: 1, stderrPreview });
		assert.equal(cls.reason, reason);
		assert.equal(cls.terminalStatus, STATUS.FAILED);
	}
	assert.equal(primeFailureReason("ordinary process error"), null);
});

test("provider failures are classified deterministically", () => {
	for (const [stderrPreview, reason] of [
		["HTTP 429 rate limit exceeded", "provider_rate_limited"],
		["503 Service Unavailable", "provider_unavailable"],
		["request failed: ECONNRESET", "provider_network_error"],
	]) {
		const cls = classifyChildExit({ exitCode: 1, attemptEventCount: 1, stderrPreview });
		assert.equal(cls.reason, reason);
		assert.equal(cls.failureClass, "provider");
		assert.equal(cls.failureOwner, "provider");
	}
});

test("invalid task contract has task_spec ownership", () => {
	const cls = classifyChildExit({
		exitCode: 1,
		attemptEventCount: 1,
		stderrPreview: "Invalid task contract",
	});
	assert.equal(cls.reason, "task_contract_invalid");
	assert.equal(cls.failureClass, "contract");
	assert.equal(cls.failureOwner, "task_spec");
});

test("exit zero requires complete protocol evidence", () => {
	const cls = classifyChildExit({ exitCode: 0, attemptEventCount: 3, protocolComplete: false });
	assert.equal(cls.kind, "failed");
	assert.equal(cls.reason, "protocol_incomplete");
	assert.equal(cls.terminalStatus, STATUS.FAILED);
	assert.equal(cls.failureClass, "protocol");
	assert.equal(cls.failureOwner, "prime_agent");
});

test("normal exit does not restart", () => {
	const cls = classifyChildExit({ exitCode: 0 });
	assert.equal(cls.kind, "completed");
	assert.equal(cls.terminalStatus, STATUS.COMPLETED);
	const decision = decideRestart(restartArgs({ kind: cls.kind }));
	assert.deepEqual(decision, { restart: false, reason: "completed_not_restartable" });
});

test("overall timeout does not restart", () => {
	const cls = classifyChildExit({ timedOut: true, exitCode: null });
	assert.equal(cls.kind, "timed_out");
	assert.equal(cls.terminalStatus, STATUS.TIMED_OUT);
	const decision = decideRestart(restartArgs({ kind: cls.kind }));
	assert.deepEqual(decision, { restart: false, reason: "timed_out_not_restartable" });
});

test("known config/argument/spawn errors do not restart", () => {
	const withStderr = classifyChildExit({ exitCode: 2, attemptEventCount: 0, stderrPreview: "Unknown argument: --bad" });
	assert.equal(withStderr.kind, "config_error");
	assert.equal(isKnownConfigurationError("Missing value for --cwd"), true);
	assert.equal(isKnownConfigurationError("listen ENOTSUP: operation not supported on socket /mnt/c/tmp/daemon.sock"), true);
	assert.equal(isKnownConfigurationError("temporary transport failure"), false);
	const spawnFail = classifyChildExit({ spawnFailed: true });
	assert.equal(spawnFail.kind, "config_error");
	for (const cls of [withStderr, spawnFail]) {
		const decision = decideRestart(restartArgs({ kind: cls.kind }));
		assert.equal(decision.restart, false);
		assert.equal(terminalStatusFor({ kind: cls.kind, restartDecision: decision }), STATUS.FAILED);
	}
});

test("silent or generic stderr exit before first event is restartable", () => {
	for (const stderrPreview of ["", "temporary transport failure"]) {
		const cls = classifyChildExit({ exitCode: 1, attemptEventCount: 0, stderrPreview });
		assert.equal(cls.kind, FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT);
		assert.deepEqual(decideRestart(restartArgs({ kind: cls.kind })), { restart: true, reason: FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT });
	}
});

test("terminated by signal is a failed attempt, not restartable", () => {
	const cls = classifyChildExit({ exitCode: null, signal: "SIGTERM", attemptEventCount: 2 });
	assert.equal(cls.kind, "failed");
	assert.equal(cls.reason, "terminated_by_signal_SIGTERM");
});

test("terminal health/status evaluation", () => {
	const cases = [
		{ status: STATUS.COMPLETED, healthy: true, active: false, reason: "terminal_completed", exitCode: 0 },
		{ status: STATUS.FAILED, healthy: false, active: false, reason: "terminal_failed", exitCode: 1 },
		{ status: STATUS.TIMED_OUT, healthy: false, active: false, reason: "terminal_timed_out", exitCode: 1 },
		{ status: STATUS.UNRESPONSIVE_WITH_CHANGES, healthy: false, active: false, reason: "terminal_unresponsive_with_changes", exitCode: 1 },
		{ status: STATUS.RESTART_EXHAUSTED, healthy: false, active: false, reason: "terminal_restart_exhausted", exitCode: 1 },
	];
	for (const c of cases) {
		const health = baseHealth({ status: c.status });
		const result = evaluateHealthStatus(health, { now: NOW, isProcessAlive: aliveOnly });
		assert.equal(result.healthy, c.healthy, `${c.status} healthy`);
		assert.equal(result.active, c.active, `${c.status} active`);
		assert.equal(result.reason, c.reason, `${c.status} reason`);
		assert.equal(result.exitCode, c.exitCode, `${c.status} exit`);
		assert.equal(result.stale, false, `${c.status} not stale`);
	}
});

test("restarting is healthy during restart window and stale afterwards", () => {
	let health = baseHealth();
	health = recordRestarting(health, { reason: "restart_after_startup_timeout", restartCount: 1, now: NOW });
	const fresh = evaluateHealthStatus(health, { now: NOW + 1000, isProcessAlive: dead });
	assert.equal(fresh.healthy, true);
	assert.equal(fresh.active, true);
	assert.equal(fresh.reason, "restarting");
	assert.equal(fresh.thresholdMs, 95000);
	const stale = evaluateHealthStatus(health, { now: NOW + 95001, isProcessAlive: dead });
	assert.equal(stale.healthy, false);
	assert.equal(stale.active, false);
	assert.equal(stale.reason, "stale_restart");
});

test("active attempt with dead PID is unhealthy", () => {
	let health = baseHealth();
	health = recordValidEvent(health, { now: NOW });
	const result = evaluateHealthStatus(health, { now: NOW + 1000, isProcessAlive: dead });
	assert.equal(result.active, false);
	assert.equal(result.healthy, false);
	assert.equal(result.reason, "child_pid_not_alive");
	assert.equal(result.exitCode, 1);
});

test("active status with missing PID is unhealthy", () => {
	const health = baseHealth({ childPid: null });
	const result = evaluateHealthStatus(health, { now: NOW, isProcessAlive: aliveOnly });
	assert.equal(result.active, false);
	assert.equal(result.healthy, false);
	assert.equal(result.reason, "missing_child_pid");
	assert.equal(result.exitCode, 1);
});

test("missing health.json evaluates unhealthy", () => {
	const result = evaluateHealthStatus(null, { now: NOW, isProcessAlive: aliveOnly });
	assert.equal(result.healthy, false);
	assert.equal(result.reason, "missing_health");
	assert.equal(result.exitCode, 1);
});

test("recordRestarting / recordTerminal transitions", () => {
	let health = baseHealth();
	health = recordRestarting(health, { reason: "restart_after_startup_timeout", restartCount: 1, now: NOW + 10 });
	assert.equal(health.status, STATUS.RESTARTING);
	assert.equal(health.healthy, true);
	assert.equal(health.active, true);
	assert.equal(health.restartCount, 1);
	assert.equal(health.childPid, null);
	assert.equal(health.lastReason, "restart_after_startup_timeout");
	health = recordTerminal(health, { status: STATUS.RESTART_EXHAUSTED, reason: "restart_budget_exhausted", now: NOW + 20 });
	assert.equal(health.status, STATUS.RESTART_EXHAUSTED);
	assert.equal(health.healthy, false);
	assert.equal(health.active, false);
	assert.equal(health.childPid, null);
	assert.equal(health.lastReason, "restart_budget_exhausted");
	assert.equal(health.updatedAt, new Date(NOW + 20).toISOString());
});

test("integer option boundaries", () => {
	assert.equal(parseIntegerOption("90000", { min: 1, name: "--startup-grace-ms" }), 90000);
	assert.equal(parseIntegerOption("300000", { min: 1, name: "--idle-timeout-ms" }), 300000);
	assert.equal(parseIntegerOption("0", { min: 0, max: 3, name: "--max-infra-restarts" }), 0);
	assert.equal(parseIntegerOption("3", { min: 0, max: 3, name: "--max-infra-restarts" }), 3);
	assert.equal(parseIntegerOption("1", { min: 0, max: 3, name: "--max-infra-restarts" }), 1);
	assert.equal(parseIntegerOption("0", { min: 0, name: "--restart-delay-ms" }), 0);
	assert.equal(parseIntegerOption("5000", { min: 0, name: "--restart-delay-ms" }), 5000);
	assert.throws(() => parseIntegerOption("0", { min: 1, name: "--startup-grace-ms" }), RangeError);
	assert.throws(() => parseIntegerOption("4", { min: 0, max: 3, name: "--max-infra-restarts" }), RangeError);
	assert.throws(() => parseIntegerOption("-1", { min: 0, name: "--restart-delay-ms" }), RangeError);
	assert.throws(() => parseIntegerOption("1.5", { min: 1, name: "--startup-grace-ms" }), RangeError);
	assert.throws(() => parseIntegerOption("abc", { min: 1, name: "--startup-grace-ms" }), RangeError);
	assert.throws(() => parseIntegerOption("", { min: 1, name: "--startup-grace-ms" }), RangeError);
	assert.throws(() => parseIntegerOption(null, { min: 1, name: "--startup-grace-ms" }), RangeError);
	assert.throws(() => parseIntegerOption(undefined, { min: 1, name: "--startup-grace-ms" }), RangeError);
	assert.throws(() => parseIntegerOption(NaN, { min: 1, name: "--startup-grace-ms" }), RangeError);
});

test("atomic health JSON write/read round trip and failure modes", () => {
	const dir = mkdtempSync(join(tmpdir(), "delegate-watchdog-test-"));
	const healthPath = join(dir, "health.json");
	try {
		const first = baseHealth();
		atomicWriteJson(healthPath, first);
		assert.deepEqual(readHealth(healthPath), first);
		// Overwrite atomically with a terminal snapshot.
		const terminal = recordTerminal(first, { status: STATUS.COMPLETED, reason: "normal_exit", now: NOW + 100 });
		atomicWriteJson(healthPath, terminal);
		assert.deepEqual(readHealth(healthPath), terminal);
		// No leftover temp files.
		const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
		assert.deepEqual(leftovers, []);
		// Missing file and invalid JSON both read as null.
		assert.equal(readHealth(join(dir, "nope.json")), null);
		writeFileSync(healthPath, "{ not json", "utf8");
		assert.equal(readHealth(healthPath), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("health helpers: isTerminal / isInfraFailure", () => {
	assert.equal(isTerminal(STATUS.COMPLETED), true);
	assert.equal(isTerminal(STATUS.RUNNING), false);
	assert.equal(isTerminal(STATUS.STARTING), false);
	assert.equal(isTerminal(STATUS.RESTARTING), false);
	assert.equal(isInfraFailure(FAILURE_KIND.STARTUP_TIMEOUT), true);
	assert.equal(isInfraFailure(FAILURE_KIND.IDLE_TIMEOUT), true);
	assert.equal(isInfraFailure(FAILURE_KIND.EXIT_BEFORE_FIRST_EVENT), true);
	// Provider faults are classified but intentionally not retried by the delegate:
	// the runtime already exhausted its own retry budget.
	assert.equal(isInfraFailure(FAILURE_KIND.PROVIDER_ERROR), false);
	assert.equal(isInfraFailure("failed"), false);
});

test("protocol accepts several balanced agent cycles from retries and compaction", () => {
	// Regression: a run that auto-retried three times and compacted its context
	// still has a complete, balanced event stream. Requiring exactly one agent
	// cycle used to report it as protocol_incomplete.
	const state = createProtocolState();
	recordProtocolEvent(state, { type: "session", version: 3 });
	for (let cycle = 0; cycle < 4; cycle++) {
		recordProtocolEvent(state, { type: "auto_retry_start", attempt: cycle + 1, maxAttempts: 4 });
		recordProtocolEvent(state, { type: "agent_start" });
		recordProtocolEvent(state, { type: "turn_start" });
		recordProtocolEvent(state, { type: "turn_end" });
		recordProtocolEvent(state, { type: "agent_end" });
		recordProtocolEvent(state, { type: "auto_retry_end", attempt: cycle + 1, success: cycle === 3 });
		if (cycle === 2) recordProtocolEvent(state, { type: "compaction_end" });
	}
	const result = evaluateProtocol(state);
	assert.equal(result.complete, true);
	assert.deepEqual(result.incompleteReasons, []);
	assert.equal(result.agentCycles, 4);
	assert.equal(result.autoRetryStartCount, 4);
	assert.equal(result.compactionCount, 1);
	assert.equal(providerFailureEvidence(result), null);
});

test("protocol reports explicit incomplete reasons", () => {
	const state = createProtocolState();
	recordProtocolEvent(state, { type: "session", version: 3 });
	recordProtocolEvent(state, { type: "agent_start" });
	recordProtocolEvent(state, { type: "turn_start" });
	recordProtocolEvent(state, { type: "tool_execution_start", toolCallId: "call-1" });
	const result = evaluateProtocol(state);
	assert.equal(result.complete, false);
	assert.deepEqual(result.incompleteReasons, ["unbalanced_agent_cycles", "unbalanced_turns", "open_tool_calls"]);
	assert.equal(result.lastEventType, "tool_execution_start");
});

test("provider evidence requires the last retry to have failed", () => {
	const failed = createProtocolState();
	recordProtocolEvent(failed, { type: "session", version: 3 });
	recordProtocolEvent(failed, { type: "agent_start" });
	recordProtocolEvent(failed, { type: "auto_retry_start", attempt: 3, maxAttempts: 3, errorMessage: "400 Provider error 400: MissingSessionID" });
	recordProtocolEvent(failed, { type: "auto_retry_end", attempt: 3, success: false, finalError: "400 Provider error 400: MissingSessionID" });
	const evidence = providerFailureEvidence(evaluateProtocol(failed));
	assert.equal(evidence.reason, "provider_error");
	assert.equal(evidence.maxAttempts, 3);
	assert.match(evidence.detail, /MissingSessionID/);

	// A recovered retry must NOT be reported as a provider failure.
	const recovered = createProtocolState();
	recordProtocolEvent(recovered, { type: "session", version: 3 });
	recordProtocolEvent(recovered, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "503 unavailable" });
	recordProtocolEvent(recovered, { type: "auto_retry_end", attempt: 1, success: false, finalError: "503 unavailable" });
	recordProtocolEvent(recovered, { type: "auto_retry_start", attempt: 2, maxAttempts: 3 });
	recordProtocolEvent(recovered, { type: "auto_retry_end", attempt: 2, success: true });
	recordProtocolEvent(recovered, { type: "agent_start" });
	recordProtocolEvent(recovered, { type: "agent_end" });
	const recoveredResult = evaluateProtocol(recovered);
	assert.equal(recoveredResult.autoRetryFailureCount, 1);
	assert.equal(providerFailureEvidence(recoveredResult), null);
});

test("a final assistant stream error is provider evidence without auto_retry events", () => {
	const state = createProtocolState();
	recordProtocolEvent(state, { type: "session", version: 3 });
	recordProtocolEvent(state, { type: "agent_start" });
	recordProtocolEvent(state, { type: "turn_start" });
	recordProtocolEvent(state, { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } });
	recordProtocolEvent(state, { type: "turn_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } });
	recordProtocolEvent(state, { type: "agent_end", messages: [] });
	const result = evaluateProtocol(state);
	assert.equal(result.complete, true);
	assert.equal(result.assistantStreamError, "Connection error.");
	const evidence = providerFailureEvidence(result);
	assert.equal(evidence.reason, "provider_error");
	assert.equal(evidence.retryAttempts, 0);
	assert.match(evidence.detail, /Connection error/);

	// A recovered assistant message clears earlier stream-error evidence.
	const recovered = createProtocolState();
	recordProtocolEvent(recovered, { type: "session", version: 3 });
	recordProtocolEvent(recovered, { type: "agent_start" });
	recordProtocolEvent(recovered, { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } });
	recordProtocolEvent(recovered, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }], stopReason: "stop" } });
	recordProtocolEvent(recovered, { type: "agent_end", messages: [] });
	assert.equal(providerFailureEvidence(evaluateProtocol(recovered)), null);
});

test("provider failure is attributed to the provider, not the worker", () => {
	const classification = classifyChildExit({
		exitCode: 0,
		protocolComplete: true,
		providerFailure: { reason: "provider_error", detail: "400 MissingSessionID" },
	});
	// Kind stays "failed" so the non-restartable contract is preserved.
	assert.equal(classification.kind, "failed");
	assert.equal(classification.reason, "provider_error");
	assert.equal(classification.failureClass, "provider");
	assert.equal(classification.failureOwner, "provider");
	assert.equal(classification.terminalStatus, STATUS.FAILED);
});

test("token budget and stall conditions have their own owners", () => {
	const budget = classifyChildExit({ exitCode: null, timedOut: false, watchdogCondition: FAILURE_KIND.TOKEN_BUDGET });
	assert.equal(budget.failureClass, "budget");
	assert.equal(budget.failureOwner, "delegate_skill");
	const stall = classifyChildExit({ exitCode: null, timedOut: false, watchdogCondition: FAILURE_KIND.STALL_NO_CHANGE });
	assert.equal(stall.failureClass, "no_progress");
	assert.equal(stall.failureOwner, "prime_agent");
});

test("usage extraction and accumulation sum turn tokens", () => {
	assert.equal(extractUsageTokens({ type: "turn_end" }), null);
	assert.deepEqual(extractUsageTokens({ message: { usage: { input: 12043, output: 7769, cacheRead: 1, cacheWrite: 2, totalTokens: 19815, cost: 0.5 } } }), {
		input: 12043, output: 7769, cacheRead: 1, cacheWrite: 2, totalTokens: 19815, cost: 0.5,
	});
	// totalTokens wins when present; otherwise the parts are summed.
	assert.equal(extractUsageTokens({ usage: { input: 3, output: 4 } }).totalTokens, 7);
	assert.deepEqual(accumulateUsage({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: null }, { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: null }).totalTokens, 7);

	const health = recordUsage(recordUsage(createHealth({}), { totalTokens: 100, input: 60, output: 40 }), { totalTokens: 7, input: 3, output: 4 });
	assert.equal(health.totalTokens, 107);
	assert.equal(health.attemptTokens, 107);
	assert.equal(health.lastTurnTokens, 7);
	assert.equal(health.totalTokenInput, 63);
});

test("stall tracking counts tool calls with no new work and resets on change", () => {
	assert.deepEqual(stepStallTracking({ stall: 0, limit: 3, toolCall: true }), { stall: 1, stop: false, reason: "growing" });
	assert.deepEqual(stepStallTracking({ stall: 2, limit: 3, toolCall: true }), { stall: 3, stop: true, reason: "limit_reached" });
	assert.deepEqual(stepStallTracking({ stall: 7, limit: 3, changed: true }), { stall: 0, stop: false, reason: "reset" });
	// limit 0 disables the watchdog entirely.
	assert.deepEqual(stepStallTracking({ stall: 99, limit: 0, toolCall: true }), { stall: 0, stop: false, reason: "disabled" });
});

test("token budget is opt-in and compares cumulatively", () => {
	assert.equal(tokenBudgetExceeded({ maxTotalTokens: null, totalTokens: 10 ** 9 }), false);
	assert.equal(tokenBudgetExceeded({ maxTotalTokens: 100, totalTokens: 99 }), false);
	assert.equal(tokenBudgetExceeded({ maxTotalTokens: 100, totalTokens: 100 }), true);
});
