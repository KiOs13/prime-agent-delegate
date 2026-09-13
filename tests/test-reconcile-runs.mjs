import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";

const SCRIPT = fileURLToPath(new URL("../skill-source/scripts/reconcile-runs.mjs", import.meta.url));

function runReconcile(root, args = []) {
	return spawnSync(process.execPath, [SCRIPT, "--runs-root", root, ...args], { encoding: "utf8" });
}

// Registered so the suite removes its fixtures instead of leaking them.
const TEMP_ROOTS = [];

after(() => {
	for (const dir of TEMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

function makeRoot() {
	const dir = mkdtempSync(join(tmpdir(), "prime-reconcile-"));
	TEMP_ROOTS.push(dir);
	return dir;
}

// The recorder writes health.json with childPid; summary.json appears on completion.
function writeRun(root, name, health, { summary = null, raw = null } = {}) {
	const runDir = join(root, name);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "health.json"), raw ?? `${JSON.stringify(health, null, 2)}\n`);
	if (summary !== null) writeFileSync(join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return runDir;
}

function readHealth(runDir) {
	return JSON.parse(readFileSync(join(runDir, "health.json"), "utf8"));
}

function minutesAgo(minutes) {
	return new Date(Date.now() - minutes * 60000).toISOString();
}

const DEAD_PID = 2147483646;

test("dry-run reports a stale run without changing health.json", () => {
	const root = makeRoot();
	const runDir = writeRun(root, "proj/stale-task", {
		runId: "r1",
		status: "running",
		childPid: DEAD_PID,
		updatedAt: minutesAgo(600),
		project: "demo",
	});
	const before = readFileSync(join(runDir, "health.json"), "utf8");
	const result = runReconcile(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /STALE r1 /);
	assert.match(result.stdout, /reason=pid_not_alive\+heartbeat_stale/);
	assert.match(result.stdout, /1 stale, 0 healthy/);
	assert.match(result.stdout, /dry-run: pass --apply/);
	assert.equal(readFileSync(join(runDir, "health.json"), "utf8"), before);
});

test("apply rewrites health.json to abandoned and keeps other fields", () => {
	const root = makeRoot();
	const runDir = writeRun(root, "proj/stale-task", {
		runId: "r1",
		status: "running",
		childPid: DEAD_PID,
		updatedAt: minutesAgo(600),
		project: "demo",
		branch: "codex/demo",
	});
	const result = runReconcile(root, ["--apply"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /RECONCILED r1/);
	assert.match(result.stdout, /1 stale, 0 healthy/);
	assert.doesNotMatch(result.stdout, /dry-run/);
	const health = readHealth(runDir);
	assert.equal(health.status, "abandoned");
	assert.equal(health.terminalReason, "stale_run_reconciled");
	assert.equal(health.failureClass, "process");
	assert.equal(health.failureOwner, "environment");
	assert.equal(health.reconciledReason, "pid_not_alive+heartbeat_stale");
	assert.ok(!Number.isNaN(Date.parse(health.reconciledAt)), "reconciledAt must be an ISO timestamp");
	// Untouched fields survive, and no temp file is left behind.
	assert.equal(health.runId, "r1");
	assert.equal(health.project, "demo");
	assert.equal(health.branch, "codex/demo");
	assert.equal(health.childPid, DEAD_PID);
	assert.equal(existsSync(join(runDir, "health.json.tmp")), false);
});

test("apply does not touch summary.json or events.jsonl", () => {
	const root = makeRoot();
	const runDir = writeRun(
		root,
		"proj/has-extra",
		{ runId: "r2", status: "running", childPid: DEAD_PID, updatedAt: minutesAgo(600) },
		{ summary: { runId: "r2", finalText: "done" } },
	);
	writeFileSync(join(runDir, "events.jsonl"), '{"type":"note"}\n');
	const summaryBefore = readFileSync(join(runDir, "summary.json"), "utf8");
	const eventsBefore = readFileSync(join(runDir, "events.jsonl"), "utf8");
	const result = runReconcile(root, ["--apply"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /0 stale, 1 healthy/);
	assert.equal(readFileSync(join(runDir, "summary.json"), "utf8"), summaryBefore);
	assert.equal(readFileSync(join(runDir, "events.jsonl"), "utf8"), eventsBefore);
	assert.equal(readHealth(runDir).status, "running");
});

test("a running run with a live pid and fresh heartbeat is left alone", () => {
	const root = makeRoot();
	const runDir = writeRun(root, "proj/live", {
		runId: "r3",
		status: "running",
		childPid: process.pid,
		updatedAt: new Date().toISOString(),
	});
	const result = runReconcile(root, ["--apply"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /0 stale, 1 healthy/);
	assert.equal(readHealth(runDir).status, "running");
});

test("a live pid with a stale heartbeat is still reconciled", () => {
	const root = makeRoot();
	const runDir = writeRun(root, "proj/zombie", {
		runId: "r4",
		status: "running",
		childPid: process.pid,
		updatedAt: minutesAgo(600),
	});
	const result = runReconcile(root, ["--apply"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /RECONCILED r4/);
	assert.match(result.stdout, /reason=pid_alive\+heartbeat_stale/);
	assert.equal(readHealth(runDir).status, "abandoned");
});

test("a missing pid counts as not alive", () => {
	const root = makeRoot();
	const runDir = writeRun(root, "proj/no-pid", { runId: "r5", status: "running", updatedAt: minutesAgo(600) });
	const result = runReconcile(root, ["--apply"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /reason=pid_missing\+heartbeat_stale/);
	assert.equal(readHealth(runDir).status, "abandoned");
});

test("--staleness-minutes controls the heartbeat window", () => {
	const root = makeRoot();
	// Live pid keeps the process check satisfied, so only the heartbeat age decides;
	// a live pid with a stale heartbeat is a wedged run and must be reconciled.
	const runDir = writeRun(root, "proj/recent", { runId: "r6", status: "running", childPid: process.pid, updatedAt: minutesAgo(30) });
	const defaultWindow = runReconcile(root);
	assert.equal(defaultWindow.status, 0, defaultWindow.stderr);
	assert.match(defaultWindow.stdout, /0 stale, 1 healthy/);

	const narrow = runReconcile(root, ["--staleness-minutes", "10", "--apply"]);
	assert.equal(narrow.status, 0, narrow.stderr);
	assert.match(narrow.stdout, /RECONCILED r6 reason=pid_alive\+heartbeat_stale/);
	assert.equal(readHealth(runDir).status, "abandoned");
});

test("completed runs and invalid health files are reported, never rewritten", () => {
	const root = makeRoot();
	const completed = writeRun(root, "proj/done", { runId: "r7", status: "completed", childPid: DEAD_PID });
	const malformed = writeRun(root, "proj/bad", null, { raw: "{ not json" });
	const result = runReconcile(root, ["--apply"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /INVALID bad .*reason=invalid_health/);
	assert.match(result.stdout, /0 stale, 1 healthy \(1 invalid_health\)/);
	assert.equal(readHealth(completed).status, "completed");
	assert.equal(readFileSync(join(malformed, "health.json"), "utf8"), "{ not json");
});

test("missing or invalid runs root exits 2", () => {
	const root = makeRoot();
	const missing = join(root, "nope");
	const absent = runReconcile(missing);
	assert.equal(absent.status, 2);
	assert.match(absent.stderr, /Runs root does not exist/);
	assert.match(absent.stderr, /nope/);

	const unknown = spawnSync(process.execPath, [SCRIPT, "--bogus"], { encoding: "utf8" });
	assert.equal(unknown.status, 2);
	assert.match(unknown.stderr, /Unknown argument: --bogus/);

	const badNumber = spawnSync(process.execPath, [SCRIPT, "--staleness-minutes", "abc"], { encoding: "utf8" });
	assert.equal(badNumber.status, 2);
	assert.match(badNumber.stderr, /--staleness-minutes/);
});
