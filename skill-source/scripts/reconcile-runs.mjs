#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const RAW_RUNS_ROOT = process.env.PRIME_DELEGATE_RUNS_ROOT ?? "C:\\Project-Prime\\runs";
const DEFAULT_STALENESS_MINUTES = 60;
const HEALTH_NAME = "health.json";
const SUMMARY_NAME = "summary.json";
const MAX_DEPTH = 5;
const STALE_STATUS = "running";
const ABANDONED_STATUS = "abandoned";
const RECONCILED_TERMINAL_REASON = "stale_run_reconciled";
const RECONCILED_FAILURE_CLASS = "process";
const RECONCILED_FAILURE_OWNER = "environment";

const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;

// Translate a Windows drive path to its WSL mount, e.g. C:/a/b -> /mnt/c/a/b.
// Returns null when the value is not a Windows drive path or the mount is absent.
function translateWindowsPath(value) {
	if (typeof value !== "string") return null;
	const candidate = value.trim().replaceAll("\\", "/");
	if (!WINDOWS_DRIVE_PATTERN.test(candidate)) return null;
	const drive = candidate[0].toLowerCase();
	const rest = candidate.slice(2).replace(/\/+/g, "/");
	const mountRoot = `/mnt/${drive}`;
	if (!existsSync(mountRoot)) return null;
	return `${mountRoot}${rest}`;
}

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(2);
}

function parseArgs(argv) {
	const options = { apply: false, stalenessMinutes: DEFAULT_STALENESS_MINUTES, runsRoot: RAW_RUNS_ROOT };
	const valueArgs = new Set(["--runs-root", "--staleness-minutes"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--apply") options.apply = true;
		else if (valueArgs.has(arg)) {
			const value = argv[++index];
			if (!value) fail(`Missing value for ${arg}`);
			if (arg === "--runs-root") options.runsRoot = resolve(value);
			else options.stalenessMinutes = Number(value);
		} else fail(`Unknown argument: ${arg}`);
	}
	if (!Number.isFinite(options.stalenessMinutes) || options.stalenessMinutes < 0) fail("--staleness-minutes must be a number >= 0");
	return options;
}

function findRunDirs(root, depth = 0) {
	if (depth > MAX_DEPTH) return [];
	const results = [];
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	if (entries.some((entry) => entry.isFile() && entry.name === HEALTH_NAME)) {
		results.push(root);
		return results;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		results.push(...findRunDirs(join(root, entry.name), depth + 1));
	}
	return results;
}

// The recorder writes `childPid`; older or hand-written health files may use `pid`.
function healthPid(health) {
	for (const key of ["pid", "childPid"]) {
		const value = health[key];
		if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	}
	return null;
}

function processAlive(pid) {
	if (pid === null) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function evaluate(runDir, stalenessMinutes, now) {
	let text;
	try {
		text = readFileSync(join(runDir, HEALTH_NAME), "utf8");
	} catch {
		return { runDir, kind: "invalid", reason: "invalid_health" };
	}
	let health;
	try {
		health = JSON.parse(text);
	} catch {
		return { runDir, kind: "invalid", reason: "invalid_health" };
	}
	if (!health || typeof health !== "object" || Array.isArray(health)) return { runDir, kind: "invalid", reason: "invalid_health" };
	if (health.status !== STALE_STATUS) return { runDir, kind: "healthy", health, reason: `status_${String(health.status)}` };
	if (existsSync(join(runDir, SUMMARY_NAME))) return { runDir, kind: "healthy", health, reason: "has_summary" };

	const pid = healthPid(health);
	const pidAlive = processAlive(pid);
	const updatedAtMs = Date.parse(String(health.updatedAt ?? ""));
	const heartbeatAgeMinutes = Number.isFinite(updatedAtMs) ? (now - updatedAtMs) / 6e4 : null;
	const heartbeatStale = heartbeatAgeMinutes !== null && heartbeatAgeMinutes > stalenessMinutes;
	if (pidAlive && !heartbeatStale) return { runDir, kind: "healthy", health, reason: "live_pid" };

	const reasons = [];
	reasons.push(pid === null ? "pid_missing" : pidAlive ? "pid_alive" : "pid_not_alive");
	if (heartbeatStale) reasons.push("heartbeat_stale");
	else reasons.push("heartbeat_fresh");
	return { runDir, kind: "stale", health, reason: reasons.join("+") };
}

function reconcile(runDir, health, reason, now) {
	const next = {
		...health,
		status: ABANDONED_STATUS,
		terminalReason: RECONCILED_TERMINAL_REASON,
		failureClass: RECONCILED_FAILURE_CLASS,
		failureOwner: RECONCILED_FAILURE_OWNER,
		reconciledAt: new Date(now).toISOString(),
		reconciledReason: reason,
	};
	const filePath = join(runDir, HEALTH_NAME);
	const tmpPath = `${filePath}.tmp`;
	writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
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
	return next;
}

const options = parseArgs(process.argv.slice(2));
// The default root is a Windows path; from WSL it resolves through /mnt/<drive>.
options.runsRoot = translateWindowsPath(options.runsRoot) ?? options.runsRoot;

if (!existsSync(options.runsRoot)) fail(`Runs root does not exist: ${options.runsRoot}`);
let rootStat;
try {
	rootStat = statSync(options.runsRoot);
} catch (error) {
	fail(`Runs root is not readable: ${options.runsRoot} (${error.message})`);
}
if (!rootStat.isDirectory()) fail(`Runs root is not a directory: ${options.runsRoot}`);

const now = Date.now();
const evaluated = findRunDirs(options.runsRoot).map((runDir) => evaluate(runDir, options.stalenessMinutes, now));
const stale = evaluated.filter((entry) => entry.kind === "stale");
const invalid = evaluated.filter((entry) => entry.kind === "invalid");
const healthy = evaluated.filter((entry) => entry.kind === "healthy");

for (const entry of invalid) {
	process.stdout.write(`INVALID ${basename(entry.runDir)} ${entry.runDir} reason=${entry.reason}\n`);
}

for (const entry of stale) {
	const runId = String(entry.health.runId ?? basename(entry.runDir));
	if (!options.apply) {
		process.stdout.write(`STALE ${runId} ${entry.runDir} reason=${entry.reason}\n`);
		continue;
	}
	reconcile(entry.runDir, entry.health, entry.reason, now);
	process.stdout.write(`RECONCILED ${runId} reason=${entry.reason}\n`);
}

const invalidSuffix = invalid.length > 0 ? ` (${invalid.length} invalid_health)` : "";
process.stdout.write(`\n${stale.length} stale, ${healthy.length} healthy${invalidSuffix}\n`);
if (!options.apply) process.stdout.write("dry-run: pass --apply to mark stale runs as abandoned\n");
process.exit(0);
