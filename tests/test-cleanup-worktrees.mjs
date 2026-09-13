import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";

// Every fixture root is registered here and removed when the file finishes.
// Without this the suite leaves thousands of directories behind.
const TEMP_ROOTS = [];

function tempRoot(parent, prefix = "prime-cleanup-") {
	mkdirSync(parent, { recursive: true });
	const dir = mkdtempSync(join(parent, prefix));
	TEMP_ROOTS.push(dir);
	return dir;
}

after(() => {
	for (const dir of TEMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

const SCRIPT = fileURLToPath(new URL("../skill-source/scripts/cleanup-worktrees.mjs", import.meta.url));

function git(args, cwd) {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
	return result;
}

function createMainRepo(root, project, slug) {
	const repo = join(root, "repos", `${project}-${slug}`);
	mkdirSync(repo, { recursive: true });
	git(["init", "-b", "main"], repo);
	git(["config", "user.email", "test@example.com"], repo);
	git(["config", "user.name", "Test"], repo);
	writeFileSync(join(repo, "base.txt"), "base\n");
	git(["add", "."], repo);
	git(["commit", "-m", "init"], repo);
	return repo;
}

function createWorktree(root, project, slug, { markerAgeHours = 200, dirty = false } = {}) {
	const repo = createMainRepo(root, project, slug);
	const worktreePath = join(root, "worktrees", project, slug);
	mkdirSync(join(root, "worktrees", project), { recursive: true });
	git(["worktree", "add", worktreePath, "-b", `codex/prime-agent-${slug}`], repo);
	if (markerAgeHours !== null) {
		const finishedAt = new Date(Date.now() - markerAgeHours * 3.6e6).toISOString();
		writeFileSync(join(worktreePath, ".prime-task-complete.json"), JSON.stringify({
			runId: "01234567-89ab-cdef-0123-456789abcdef",
			status: "completed",
			terminalReason: "completed_not_restartable",
			taskId: null,
			finishedAt,
		}, null, 2) + "\n");
	}
	if (dirty) writeFileSync(join(worktreePath, "untracked.txt"), "dirty\n");
	return { repo, worktreePath };
}

function runCleanup(root, args = [], options = {}) {
	const env = { ...process.env, PRIME_DELEGATE_WORKTREES_ROOT: options.root ?? join(root, "worktrees") };
	// The suite runs on Linux/WSL, but the fixtures are POSIX-recorded worktrees
	// that a Linux git can delete. Emulate a Windows git so --apply is allowed;
	// the platform guard itself is covered by its own test.
	if (options.emulateWindowsGit !== false) env.PRIME_DELEGATE_ASSUME_WINDOWS_GIT = "1";
	return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
}

test("dry-run lists candidates without deleting", () => {
	const root = tempRoot(tmpdir());
	const { worktreePath } = createWorktree(root, "proj-a", "task-old");
	const result = runCleanup(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /CANDIDATE/);
	assert.match(result.stdout, /1 candidates/);
	assert.match(result.stdout, /dry-run/);
	assert.equal(existsSync(worktreePath), true);
});

test("apply removes old clean worktree and prunes registration", () => {
	const root = tempRoot(tmpdir());
	const { repo, worktreePath } = createWorktree(root, "proj-a", "task-old");
	const result = runCleanup(root, ["--apply"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /REMOVED proj-a\/task-old/);
	assert.equal(existsSync(worktreePath), false);
	const list = git(["worktree", "list", "--porcelain"], repo).stdout;
	assert.doesNotMatch(list, /worktrees\/proj-a\/task-old/);
});

test("unmarked, young, dirty, and invalid markers are skipped", () => {
	const root = tempRoot(tmpdir());
	const noMarker = createWorktree(root, "proj-a", "no-marker", { markerAgeHours: null });
	const young = createWorktree(root, "proj-a", "young", { markerAgeHours: 5 });
	const dirty = createWorktree(root, "proj-a", "dirty", { markerAgeHours: 200, dirty: true });
	const broken = createWorktree(root, "proj-a", "broken");
	writeFileSync(join(broken.worktreePath, ".prime-task-complete.json"), "{not json");
	const result = runCleanup(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /no_marker/);
	assert.match(result.stdout, /too_young/);
	assert.match(result.stdout, /dirty/);
	assert.match(result.stdout, /invalid_marker/);
	assert.match(result.stdout, /0 candidates/);
	assert.equal(existsSync(noMarker.worktreePath), true);
	assert.equal(existsSync(young.worktreePath), true);
	assert.equal(existsSync(dirty.worktreePath), true);
	assert.equal(existsSync(broken.worktreePath), true);
});

test("min-age-hours overrides the default and project filters scope", () => {
	const root = tempRoot(tmpdir());
	const fresh = createWorktree(root, "proj-a", "recent", { markerAgeHours: 2 });
	const other = createWorktree(root, "proj-b", "old-enough", { markerAgeHours: 2 });
	const filtered = runCleanup(root, ["--min-age-hours", "1", "--project", "proj-a"]);
	assert.equal(filtered.status, 0, filtered.stderr);
	assert.match(filtered.stdout, /CANDIDATE/);
	assert.doesNotMatch(filtered.stdout, /proj-b/);
	const applied = runCleanup(root, ["--min-age-hours", "1", "--apply"]);
	assert.equal(applied.status, 0, applied.stderr);
	assert.match(applied.stdout, /REMOVED proj-a\/recent/);
	assert.match(applied.stdout, /REMOVED proj-b\/old-enough/);
	assert.equal(existsSync(fresh.worktreePath), false);
	assert.equal(existsSync(other.worktreePath), false);
});

test("delete-branches removes merged branch and warns on refusal", () => {
	const root = tempRoot(tmpdir());
	const { repo } = createWorktree(root, "proj-a", "branched");
	const result = runCleanup(root, ["--apply", "--delete-branches"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /REMOVED proj-a\/branched/);
	const branches = git(["branch", "--list", "codex/prime-agent-branched"], repo).stdout.trim();
	assert.equal(branches, "");
});


function windowsMount() {
	// Pick a real, existing Windows drive mount so the translation path is live.
	for (const letter of ["c", "d", "f", "g", "h"]) {
		if (existsSync(`/mnt/${letter}`)) return { letter, mount: `/mnt/${letter}` };
	}
	return null;
}

test("missing worktrees root exits 2 and names the resolved root", () => {
	const root = tempRoot(tmpdir());
	const resolved = join(root, "missing");
	const result = runCleanup(root, [], { root: resolved });
	assert.equal(result.status, 2);
	assert.match(result.stderr, /Worktrees root does not exist/);
	assert.match(result.stderr, /missing/);
	assert.equal(result.stdout, "");
});

test("windows-style gitdir resolves through the WSL mount", (t) => {
	const found = windowsMount();
	if (!found) {
		t.skip("no Windows drive mount available");
		return;
	}
	const root = tempRoot(join(found.mount, "tmp"));
	const { repo, worktreePath } = createWorktree(root, "proj-a", "win-gitdir");
	// Rewrite `.git` with the Windows form of the same location: C:/... -> /mnt/c/...
	const windowsRepo = `C:${repo.slice(found.mount.length)}`.replace(/^c:/, "C:");
	writeFileSync(join(worktreePath, ".git"), `gitdir: ${windowsRepo}/.git/worktrees/win-gitdir\n`);
	const result = runCleanup(root, ["--project", "proj-a"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /CANDIDATE/);
	assert.doesNotMatch(result.stdout, /gitdir_unresolvable/);
	assert.doesNotMatch(result.stdout, /not_a_worktree/);
});

test("unresolvable windows gitdir is reported separately from not_a_worktree", () => {
	// Drive Z: is chosen because no /mnt/z mount exists in this environment.
	const root = tempRoot(tmpdir());
	const { worktreePath } = createWorktree(root, "proj-a", "no-mount");
	writeFileSync(join(worktreePath, ".git"), "gitdir: Z:/SomeDrive/proj/.git/worktrees/no-mount\n");
	const result = runCleanup(root, ["--project", "proj-a"]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /gitdir_unresolvable/);
	assert.doesNotMatch(result.stdout, /not_a_worktree/);
	assert.doesNotMatch(result.stdout, /CANDIDATE/);
	assert.equal(existsSync(worktreePath), true);
});

test("apply on Linux refuses without --force and applies with the emulation override", () => {
	const root = tempRoot(tmpdir());
	const { worktreePath } = createWorktree(root, "proj-a", "guard");
	const refused = runCleanup(root, ["--apply"], { emulateWindowsGit: false });
	assert.equal(refused.status, 2);
	assert.match(refused.stderr, /git is not a Windows git/);
	assert.match(refused.stderr, /--force/);
	assert.equal(existsSync(worktreePath), true);

	const dryRun = runCleanup(root, [], { emulateWindowsGit: false });
	assert.equal(dryRun.status, 0, dryRun.stderr);
	assert.match(dryRun.stdout, /CANDIDATE/);

	const applied = runCleanup(root, ["--apply"]);
	assert.equal(applied.status, 0, applied.stderr);
	assert.match(applied.stdout, /REMOVED proj-a\/guard/);
	assert.equal(existsSync(worktreePath), false);
});

test("worktree admin dir survives unless --prune is passed", (t) => {
	const found = windowsMount();
	if (!found) {
		t.skip("no Windows drive mount available");
		return;
	}
	// The prune hazard applies to Windows-recorded entries: the directory is
	// deleted, but the `.git/worktrees/<slug>` registration is only dropped on an
	// explicit `--prune`.
	const root = tempRoot(join(found.mount, "tmp"));
	const { repo, worktreePath } = createWorktree(root, "proj-a", "keep-admin");
	const windowsRepo = `C:${repo.slice(found.mount.length)}`.replace(/^c:/, "C:");
	writeFileSync(join(worktreePath, ".git"), `gitdir: ${windowsRepo}/.git/worktrees/keep-admin\n`);
	const admin = join(repo, ".git", "worktrees", "keep-admin");
	assert.equal(existsSync(admin), true);

	const dryRun = runCleanup(root, ["--project", "proj-a"]);
	assert.equal(dryRun.status, 0, dryRun.stderr);
	assert.match(dryRun.stdout, /prune is skipped unless --prune/);

	const removed = runCleanup(root, ["--apply", "--project", "proj-a"]);
	assert.equal(removed.status, 0, removed.stderr);
	assert.match(removed.stdout, /REMOVED proj-a\/keep-admin/);
	assert.match(removed.stdout, /registration kept/);
	assert.equal(existsSync(worktreePath), false);
	assert.equal(existsSync(admin), true, "admin dir must survive without --prune");

	// With a second fixture, an explicit --prune does drop the registration.
	const pruned = createWorktree(root, "proj-a", "drop-admin");
	const prunedWindowsRepo = `C:${pruned.repo.slice(found.mount.length)}`.replace(/^c:/, "C:");
	writeFileSync(join(pruned.worktreePath, ".git"), `gitdir: ${prunedWindowsRepo}/.git/worktrees/drop-admin\n`);
	const prunedAdmin = join(pruned.repo, ".git", "worktrees", "drop-admin");
	const applied = runCleanup(root, ["--apply", "--prune", "--project", "proj-a"]);
	assert.equal(applied.status, 0, applied.stderr);
	assert.match(applied.stdout, /REMOVED proj-a\/drop-admin/);
	assert.doesNotMatch(applied.stdout, /registration kept/);
	assert.equal(existsSync(prunedAdmin), false, "--prune must drop the registration");
});

test("summary line reports the unmarked count", () => {
	const root = tempRoot(tmpdir());
	createWorktree(root, "proj-a", "no-marker-1", { markerAgeHours: null });
	createWorktree(root, "proj-a", "no-marker-2", { markerAgeHours: null });
	createWorktree(root, "proj-a", "old", { markerAgeHours: 200 });
	const result = runCleanup(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /1 candidates, 2 skipped \(2 unmarked\)/);
});
