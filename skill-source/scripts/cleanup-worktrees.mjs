#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const RAW_WORKTREES_ROOT = process.env.PRIME_DELEGATE_WORKTREES_ROOT ?? "C:\\Project-Prime\\worktrees";
const DEFAULT_MIN_AGE_HOURS = 168;
const MARKER_NAME = ".prime-task-complete.json";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_GIT_OVERRIDE_ENV = "PRIME_DELEGATE_ASSUME_WINDOWS_GIT";

function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(2);
}

function parseArgs(argv) {
	const options = { apply: false, deleteBranches: false, force: false, prune: false, minAgeHours: DEFAULT_MIN_AGE_HOURS, project: null };
	const valueArgs = new Set(["--project", "--min-age-hours"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--apply") options.apply = true;
		else if (arg === "--delete-branches") options.deleteBranches = true;
		else if (arg === "--force") options.force = true;
		else if (arg === "--prune") options.prune = true;
		else if (valueArgs.has(arg)) {
			const value = argv[++index];
			if (!value) fail(`Missing value for ${arg}`);
			if (arg === "--project") options.project = value;
			else options.minAgeHours = Number(value);
		} else fail(`Unknown argument: ${arg}`);
	}
	if (!Number.isFinite(options.minAgeHours) || options.minAgeHours < 0) fail("--min-age-hours must be a number >= 0");
	return options;
}

function git(args, cwd) {
	return spawnSync("git", cwd ? ["-C", cwd, ...args] : args, { encoding: "utf8", windowsHide: true });
}

// Deleting a worktree recorded by Git for Windows is only safe from a Windows git.
// A Linux/WSL git cannot resolve the Windows gitdir values in those admin files.
function isWindowsGit() {
	if (process.env[WINDOWS_GIT_OVERRIDE_ENV] === "1") return true;
	if (process.platform !== "win32") return false;
	const version = git(["--version"]);
	return version.status === 0 && /windows/i.test(version.stdout || "");
}

function normalizePath(value) {
	return value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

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

// Resolve the main repo and worktree admin dir recorded in a worktree `.git` file.
// `crossHost` marks entries created by a Windows git, whose stored paths a Linux
// git cannot address directly.
function resolveGitFile(worktreePath, root) {
	const unresolved = { mainRepo: null, gitDir: null, rawGitDir: null, crossHost: false, reason: "not_a_worktree" };
	let content;
	try {
		content = readFileSync(join(worktreePath, ".git"), "utf8").trim();
	} catch {
		return unresolved;
	}
	const match = content.match(/^gitdir:\s*(.+)$/m);
	if (!match) return unresolved;
	const rawGitDir = match[1].trim().replace(/[\\/]+$/, "");
	const crossHost = WINDOWS_DRIVE_PATTERN.test(rawGitDir);
	const layout = rawGitDir.match(/^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/);
	if (!layout) return { ...unresolved, rawGitDir, crossHost };
	const mainRepoRaw = layout[1];
	const normalizedRoot = normalizePath(root);
	const normalizedRepo = normalizePath(mainRepoRaw);
	if (normalizedRepo === normalizedRoot || normalizedRepo.startsWith(`${normalizedRoot}/`)) return { mainRepo: null, gitDir: null, rawGitDir, crossHost, reason: "not_a_worktree" };
	const resolveExisting = (value) => {
		if (existsSync(value)) return value;
		const translated = translateWindowsPath(value);
		return translated && existsSync(translated) ? translated : null;
	};
	const mainRepo = resolveExisting(mainRepoRaw);
	const gitDir = resolveExisting(rawGitDir);
	if (!mainRepo && !gitDir) {
		if (crossHost) return { mainRepo: null, gitDir: null, rawGitDir, crossHost, reason: "gitdir_unresolvable", detail: `gitdir=${rawGitDir}` };
		return { mainRepo: null, gitDir: null, rawGitDir, crossHost, reason: "not_a_worktree" };
	}
	if (!mainRepo) return { mainRepo: null, gitDir, rawGitDir, crossHost, reason: "main_repo_missing", detail: `gitdir=${rawGitDir}` };
	return { mainRepo, gitDir, rawGitDir, crossHost, reason: null };
}

// Prefer the explicit admin dir when known: a worktree whose `.git` file holds a
// Windows path cannot be addressed by `git -C <worktree>`.
function worktreeGit(entry, args) {
	if (entry.gitDir) return git(["--git-dir", entry.gitDir, "--work-tree", entry.path, ...args]);
	return git(args, entry.path);
}

function listWorktrees(root, projectFilter) {
	if (!existsSync(root)) return [];
	const results = [];
	for (const project of readdirSync(root, { withFileTypes: true })) {
		if (!project.isDirectory()) continue;
		if (projectFilter && project.name !== projectFilter) continue;
		const projectPath = join(root, project.name);
		for (const entry of readdirSync(projectPath, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const worktreePath = join(projectPath, entry.name);
			if (!existsSync(join(worktreePath, ".git"))) continue;
			results.push({ project: project.name, slug: entry.name, path: worktreePath, ...resolveGitFile(worktreePath, root) });
		}
	}
	return results;
}

function evaluate(entry, minAgeHours, now) {
	const skip = (reason, detail) => ({ ...entry, candidate: false, reason, detail: detail ?? null, marker: null, ageHours: null, mainRepo: null, gitDir: null });
	const markerPath = join(entry.path, MARKER_NAME);
	if (!existsSync(markerPath)) return skip("no_marker");
	let marker;
	try {
		marker = JSON.parse(readFileSync(markerPath, "utf8"));
	} catch {
		return skip("invalid_marker");
	}
	if (!marker || typeof marker !== "object" || !UUID_PATTERN.test(String(marker.runId ?? ""))) return skip("invalid_marker");
	const finishedAt = Date.parse(String(marker.finishedAt ?? ""));
	if (!Number.isFinite(finishedAt)) return skip("invalid_marker");
	const ageHours = (now - finishedAt) / 3.6e6;
	if (ageHours < minAgeHours) return skip("too_young", `${ageHours.toFixed(1)}h`);
	if (!entry.gitDir && entry.reason) return skip(entry.reason, entry.detail);
	const status = worktreeGit({ ...entry, gitDir: entry.gitDir }, ["status", "--porcelain"]);
	if (status.status !== 0) {
		const statusText = (status.stderr || status.stdout || "").trim();
		const fatal = statusText.split(/\r?\n/).find((line) => line.toLowerCase().startsWith("fatal:")) ?? statusText;
		if (/not a git repository/i.test(fatal)) return skip("gitdir_unresolvable", `gitdir=${entry.rawGitDir ?? "unknown"}`);
		return skip("git_status_failed", fatal.slice(0, 200));
	}
	const dirtyLines = status.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.filter((line) => line !== `?? ${MARKER_NAME}`);
	if (dirtyLines.length > 0) return skip("dirty", dirtyLines.slice(0, 5).join("; "));
	if (!entry.mainRepo) return skip("main_repo_missing", entry.detail);
	return { ...entry, candidate: true, reason: "CANDIDATE", detail: null, marker, ageHours };
}

function resolveBranch(entry) {
	const result = worktreeGit(entry, ["rev-parse", "--abbrev-ref", "HEAD"]);
	return result.status === 0 ? result.stdout.trim() : null;
}

function restoreMarker(markerPath, content) {
	try {
		writeFileSync(markerPath, content);
	} catch {
		// best effort restore
	}
}

function removeWorktree(entry, deleteBranches, prune) {
	const markerPath = join(entry.path, MARKER_NAME);
	const branch = resolveBranch(entry);
	let markerContent = null;
	try {
		markerContent = readFileSync(markerPath, "utf8");
	} catch {}
	try {
		rmSync(markerPath);
	} catch {}
	const remove = git(["-C", entry.mainRepo, "worktree", "remove", entry.path]);
	let registrationLeft = remove.status !== 0;
	if (registrationLeft) {
		// A Linux git rejects removing a worktree recorded by Git for Windows
		// ("not a .git file"). The candidate already passed the clean-status
		// check, so deleting just the directory is safe; the admin dir is left
		// for an explicit `--prune`, because prune from Linux/WSL is destructive
		// for other entries in the same repo.
		if (!entry.gitDir || !existsSync(entry.gitDir)) {
			if (markerContent !== null) restoreMarker(markerPath, markerContent);
			return { ok: false, branch, branchWarning: null, registrationLeft: false, reason: (remove.stderr || remove.stdout || "").trim().slice(0, 200) };
		}
		try {
			rmSync(entry.path, { recursive: true, force: true });
		} catch (error) {
			if (markerContent !== null) restoreMarker(markerPath, markerContent);
			return { ok: false, branch, branchWarning: null, registrationLeft: false, reason: `worktree_remove_failed: ${error.message}`.slice(0, 200) };
		}
	}
	let branchWarning = null;
	if (deleteBranches && branch && branch !== "HEAD") {
		const deletion = git(["branch", "-d", branch], entry.mainRepo);
		if (deletion.status !== 0) branchWarning = "branch_not_merged";
	}
	// Opt-in only: from Linux/WSL `git worktree prune` deletes admin dirs for
	// entries whose stored Windows gitdir cannot be stat'ed, which unregisters
	// live worktrees, so it must never run implicitly.
	if (prune && registrationLeft) git(["worktree", "prune"], entry.mainRepo);
	if (registrationLeft && entry.gitDir && !existsSync(entry.gitDir)) registrationLeft = false;
	return { ok: true, branch, branchWarning, registrationLeft, reason: null };
}

function formatAge(ageHours) {
	if (ageHours === null) return "-";
	if (ageHours < 48) return `${ageHours.toFixed(1)}h`;
	return `${(ageHours / 24).toFixed(1)}d`;
}

const options = parseArgs(process.argv.slice(2));
const WORKTREES_ROOT = translateWindowsPath(RAW_WORKTREES_ROOT) ?? resolve(RAW_WORKTREES_ROOT);

if (!existsSync(WORKTREES_ROOT)) fail(`Worktrees root does not exist: ${WORKTREES_ROOT}`);

const now = Date.now();
const entries = listWorktrees(WORKTREES_ROOT, options.project).map((entry) => evaluate(entry, options.minAgeHours, now));

// Deleting a Windows-recorded worktree is only safe with Git for Windows.
// Refuse --apply from a Linux/WSL git unless the operator forces it.
if (options.apply && !isWindowsGit() && !options.force) {
	const crossHost = entries.filter((entry) => entry.candidate && entry.crossHost).length;
	const detail = crossHost > 0 ? `; ${crossHost} candidate(s) record a Windows gitdir that this git cannot resolve` : "";
	fail(`Refusing --apply: git is not a Windows git (platform=${process.platform})${detail}. Deleting Windows-recorded worktrees from Linux/WSL is unsafe; pass --force to override.`);
}

// `git worktree prune` is opt-in, but from Linux/WSL it can delete admin dirs for
// unrelated entries in the same repo whose stored Windows gitdir cannot be stat'ed.
if (options.prune && !isWindowsGit() && !options.force) {
	process.stderr.write(`warning: --prune from a non-Windows git (platform=${process.platform}) can unregister unrelated worktrees; prefer running prune from Git for Windows\n`);
}

const columnNames = ["project", "slug", "age", "status", "reason", "detail"];
const rows = entries.map((entry) => [entry.project, entry.slug, formatAge(entry.ageHours), entry.marker?.status ?? "-", entry.reason, entry.detail ?? ""]);
const widths = columnNames.map((name, index) => Math.max(name.length, ...rows.map((row) => row[index].length)));
const pad = (value, index) => value.padEnd(widths[index]);
process.stdout.write(`${columnNames.map(pad).join("  ").trimEnd()}\n`);
for (const row of rows) process.stdout.write(`${row.map(pad).join("  ").trimEnd()}\n`);

const candidates = entries.filter((entry) => entry.candidate);
const skipped = entries.filter((entry) => !entry.candidate);
const unmarked = skipped.filter((entry) => entry.reason === "no_marker").length;
process.stdout.write(`\n${candidates.length} candidates, ${skipped.length} skipped (${unmarked} unmarked)\n`);

if (!options.apply) {
	process.stdout.write("dry-run: pass --apply to delete\n");
	if (!options.prune) process.stdout.write("dry-run: worktree prune is skipped unless --prune is passed\n");
	process.exit(0);
}

let failures = 0;
for (const entry of candidates) {
	const result = removeWorktree(entry, options.deleteBranches, options.prune);
	if (result.ok) {
		const warnings = [];
		if (result.branchWarning) warnings.push(`${result.branchWarning}: ${result.branch}`);
		if (result.registrationLeft) warnings.push("registration kept; pass --prune to drop it");
		const suffix = warnings.length > 0 ? ` (${warnings.join("; ")})` : "";
		process.stdout.write(`REMOVED ${entry.project}/${entry.slug}${suffix}\n`);
	} else {
		failures++;
		process.stdout.write(`REMOVE_FAILED ${entry.project}/${entry.slug}: ${result.reason}\n`);
	}
}
process.exit(failures > 0 ? 1 : 0);
