#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
	process.stdout.write(`${process.env.PRIME_AGENT_DELEGATE_FAKE_VERSION ?? "prime-agent 0.8.0-test"}\n`);
	process.exit(0);
}
if (args.includes("status") && args.includes("--json")) {
	process.stdout.write("[]\n");
	process.exit(0);
}

const scenario = process.env.PRIME_AGENT_DELEGATE_FAKE_SCENARIO ?? "normal";
const cwdIndex = args.indexOf("--cwd");
const cwd = cwdIndex >= 0 ? args[cwdIndex + 1] : null;
function makeChange() {
	if (["no-change", "hang-after-prompt", "hang-with-descendant"].includes(scenario)) return;
	if (scenario === "change-then-hang") {
		// Partial work, then hang: used to prove an interrupted run keeps its diff.
		if (cwd && existsSync(cwd)) {
			writeFileSync(
				join(cwd, process.env.PRIME_AGENT_DELEGATE_FAKE_CHANGE ?? "fake-prime-output.txt"),
				"partial work before interrupt\n",
				"utf8",
			);
		}
		return;
	}
	if (!(args.includes("--autonomous") || process.env.PRIME_AGENT_DELEGATE_FAKE_FORCE_CHANGE === "1") || !cwd || !existsSync(cwd)) return;
	writeFileSync(
		join(cwd, process.env.PRIME_AGENT_DELEGATE_FAKE_CHANGE ?? "fake-prime-output.txt"),
		"created by fake Prime\n",
		"utf8",
	);
	if (scenario === "unauthorized-change") {
		writeFileSync(join(cwd, "unauthorized.txt"), "outside allowlist\n", "utf8");
	}
}

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const normal = [
	{ type: "session", version: 3 },
	{ type: "agent_start" },
	{ type: "turn_start" },
	{ type: "message_start" },
	{ type: "message_update", delta: "streamed-secret-token" },
	{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "complete message" }] } },
	{ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "README.md" } },
	{ type: "tool_execution_update", toolCallId: "tool-1", delta: "partial result" },
	{ type: "tool_execution_end", toolCallId: "tool-1", toolName: "read", result: { content: "complete tool result" } },
	{ type: "turn_end" },
	{ type: "agent_end", messages: [] },
];

function emitScenario({ includeSession = true } = {}) {
	const lifecycle = includeSession ? normal : normal.slice(1);
	if (scenario === "recovered-gate") {
		emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Autonomous gate failed: false (exit code 1). Continue and fix the task." }] } });
	}
	if (scenario === "no-events") return;
	if (scenario === "provider-429" || scenario === "provider-503") {
		for (const event of lifecycle.slice(0, includeSession ? 2 : 1)) emit(event);
		process.stderr.write(scenario === "provider-429" ? "HTTP 429 rate limit exceeded\n" : "HTTP 503 Service Unavailable\n");
		process.exitCode = 1;
		return;
	}
	if (scenario === "task-spec") {
		for (const event of lifecycle.slice(0, includeSession ? 2 : 1)) emit(event);
		process.stderr.write("Invalid task contract\n");
		process.exitCode = 1;
		return;
	}
	if (scenario === "malformed") {
		for (const event of lifecycle) emit(event);
		process.stdout.write("{malformed\n");
		return;
	}
	if (scenario === "missing-agent-end") {
		for (const event of lifecycle.slice(0, -1)) emit(event);
		return;
	}
	if (scenario === "unmatched-tool") {
		for (const event of lifecycle) emit(event);
		emit({ type: "tool_execution_end", toolCallId: "missing" });
		return;
	}
	if (scenario === "repeated-tool-failure") {
		for (const event of lifecycle.slice(0, includeSession ? 3 : 2)) emit(event);
		for (let index = 1; index <= 12; index++) {
			const toolCallId = `failed-tool-${index}`;
			emit({ type: "tool_execution_start", toolCallId, toolName: "ipython" });
			emit({
				type: "tool_execution_end",
				toolCallId,
				toolName: "ipython",
				result: { content: [{ type: "text", text: "Kernel has been shut down" }], details: { durationMs: index } },
				isError: true,
			});
		}
		return;
	}
	if (scenario === "provider-retry-exhausted") {
		// Balanced stream, exit zero: only the auto_retry events reveal the fault.
		if (includeSession) emit({ type: "session", version: 3 });
		const providerError = "400 Provider error 400: MissingSessionID";
		for (let attempt = 1; attempt <= 3; attempt++) {
			emit({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 500, errorMessage: providerError });
			emit({ type: "agent_start" });
			emit({ type: "turn_start", turn: attempt });
			emit({ type: "turn_end", turn: attempt, message: { role: "assistant", content: [], usage: { input: 100, output: 10, totalTokens: 110 } } });
			emit({ type: "agent_end", messages: [] });
			emit({ type: "auto_retry_end", attempt, success: false, finalError: providerError });
		}
		return;
	}
	if (scenario === "provider-stream-error") {
		// Prime Agent 0.10 RPC: balanced stream and exit 0, no auto_retry
		// events, but the final assistant message reports stopReason "error".
		if (includeSession) emit({ type: "session", version: 3 });
		emit({ type: "agent_start" });
		emit({ type: "turn_start", turn: 1 });
		emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } });
		emit({ type: "turn_end", turn: 1, message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } });
		emit({ type: "agent_end", messages: [] });
		return;
	}
	if (scenario === "usage-turns") {
		if (includeSession) emit({ type: "session", version: 3 });
		emit({ type: "agent_start" });
		for (let turn = 1; turn <= 3; turn++) {
			emit({ type: "turn_start", turn });
			emit({
				type: "turn_end",
				turn,
				message: {
					role: "assistant",
					content: [{ type: "text", text: `turn ${turn}` }],
					usage: { input: 1000, output: 200, cacheRead: 10, cacheWrite: 5, totalTokens: 1215, cost: 0.01 },
				},
			});
		}
		emit({ type: "agent_end", messages: [] });
		return;
	}
	if (scenario === "stall-after-change") {
		if (includeSession) emit({ type: "session", version: 3 });
		emit({ type: "agent_start" });
		makeChange();
		emit({ type: "turn_start", turn: 1 });
		emit({ type: "tool_execution_start", toolCallId: "tool-change", toolName: "write" });
		emit({ type: "tool_execution_end", toolCallId: "tool-change", toolName: "write", result: { content: "written" } });
		emit({ type: "turn_end", turn: 1 });
		// Then keep calling tools without touching the worktree again.
		for (let index = 1; index <= 12; index++) {
			emit({ type: "turn_start", turn: index + 1 });
			emit({ type: "tool_execution_start", toolCallId: `tool-idle-${index}`, toolName: "ipython" });
			emit({ type: "tool_execution_end", toolCallId: `tool-idle-${index}`, toolName: "ipython", result: { content: "nothing changed" } });
			emit({ type: "turn_end", turn: index + 1 });
		}
		return;
	}
	if (scenario === "max-turns") {
		if (includeSession) emit({ type: "session", version: 3 });
		emit({ type: "agent_start" });
		for (let index = 1; index <= 15; index++) {
			emit({ type: "turn_start", turn: index });
			emit({ type: "turn_end", turn: index });
		}
		emit({ type: "agent_end", messages: [] });
		return;
	}
	if (scenario === "runaway-turns") {
		if (includeSession) emit({ type: "session", version: 3 });
		emit({ type: "agent_start" });
		// Turn 1: productive (tool call + text) - must reset the streak.
		emit({ type: "turn_start", turn: 1 });
		emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "read", args: { path: "README.md" } });
		emit({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "read", result: { content: "ok" } });
		emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reading done" }] } });
		emit({ type: "turn_end", turn: 1 });
		// Turns 2 and 3: silent full-budget turns (no tool call, no text).
		for (let index = 2; index <= 3; index++) {
			emit({ type: "turn_start", turn: index });
			emit({ type: "message_end", message: { role: "assistant", content: [], usage: { output: 16384 }, stopReason: "length" } });
			emit({ type: "turn_end", turn: index, message: { role: "assistant", content: [], usage: { output: 16384 }, stopReason: "length" } });
		}
		emit({ type: "agent_end", messages: [] });
		return;
	}
	for (const event of lifecycle) emit(event);
}

if (args[args.indexOf("--mode") + 1] === "rpc") {
	let input = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		input += chunk;
		let newline = input.indexOf("\n");
		while (newline !== -1) {
			const line = input.slice(0, newline).replace(/\r$/, "");
			input = input.slice(newline + 1);
			if (line) {
				if (scenario === "rpc-malformed-handshake") {
					process.stdout.write("{malformed\n");
					continue;
				}
				const command = JSON.parse(line);
				if (command.type === "get_state") {
					emit(scenario === "rpc-reject-handshake"
						? { id: command.id, type: "response", command: "get_state", success: false, error: "rejected" }
						: { id: command.id, type: "response", command: "get_state", success: true, data: { sessionId: "fake-rpc-session" } });
				} else if (command.type === "prompt") {
					const promptDelay = Number(process.env.PRIME_AGENT_DELEGATE_FAKE_PROMPT_DELAY_MS);
					if (Number.isFinite(promptDelay) && promptDelay > 0) {
						const deadline = Date.now() + promptDelay;
						while (Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, deadline - Date.now()));
					}
					const expected = process.env.PRIME_AGENT_DELEGATE_FAKE_EXPECT_PROMPT_SHA256;
					const actual = createHash("sha256").update(command.message, "utf8").digest("hex");
					if (expected && actual !== expected) {
						emit({ id: command.id, type: "response", command: "prompt", success: false, error: `prompt sha mismatch: ${actual}` });
						continue;
					}
					if (scenario === "rpc-reject-prompt") {
						emit({ id: command.id, type: "response", command: "prompt", success: false, error: "rejected" });
						continue;
					}
					if (scenario === "inline-truncated" && !command.message.startsWith("TASK MANIFEST:")) {
						emit({ id: command.id, type: "response", command: "prompt", success: true });
						emit({ type: "agent_start" });
						emit({ type: "turn_start" });
						emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "task_integrity_mismatch" }] } });
						emit({ type: "turn_end" });
						emit({ type: "agent_end", messages: [] });
						continue;
					}
					if (process.env.PRIME_AGENT_DELEGATE_FAKE_PROMPT_ECHO) {
						writeFileSync(process.env.PRIME_AGENT_DELEGATE_FAKE_PROMPT_ECHO, command.message, "utf8");
					}
					makeChange();
					emit({ id: command.id, type: "response", command: "prompt", success: true });
					if (scenario === "change-then-hang" || scenario === "hang-after-prompt" || scenario === "hang-with-descendant") {
						// Emit one event so the delegate sees a live agent, then hang without changes.
						emit({ type: "turn_start" });
						if (scenario === "hang-with-descendant") {
							const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
							writeFileSync(process.env.PRIME_AGENT_DELEGATE_FAKE_CHILD_PID_FILE, String(descendant.pid), "utf8");
						}
						Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600000);
					}
					emitScenario({ includeSession: false });
				}
			}
			newline = input.indexOf("\n");
		}
	});
	process.stdin.resume();
} else {
	const prompt = args.at(-1) ?? "";
	if (prompt.includes("TASK MANIFEST:") && !prompt.startsWith("TASK MANIFEST:")) {
		process.stderr.write("TASK MANIFEST must be the first split-prompt instruction\n");
		process.exit(2);
	}
	if (scenario === "inline-truncated" && !prompt.startsWith("TASK MANIFEST:")) {
		emit({ type: "session", version: 3 });
		emit({ type: "agent_start" });
		emit({ type: "turn_start" });
		emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "task_integrity_mismatch" }] } });
		emit({ type: "turn_end" });
		emit({ type: "agent_end", messages: [] });
	} else {
		makeChange();
		emitScenario();
	}
}
