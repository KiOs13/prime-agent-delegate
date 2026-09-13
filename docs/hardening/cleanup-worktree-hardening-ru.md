# Task: implement hardening fixes in git worktree `cleanup-hardening`

## Environment
- Repo (main checkout, DO NOT EDIT its working tree): /mnt/c/Project/Prime-agent-delegate
- YOUR worktree (edit files ONLY here): /mnt/c/Project/Prime-agent-delegate/worktrees/cleanup-hardening
- Branch already checked out there: `hardening/cleanup-worktrees`, base commit 07fdf66, currently CLEAN.
- Use WSL git: `cd /mnt/c/Project/Prime-agent-delegate/worktrees/cleanup-hardening && git ...`
  IMPORTANT: if a leaked GIT_DIR/GIT_WORK_TREE env var exists, unset it first (`env | grep GIT_`).
- Node: /usr/bin/node (v24). Run tests with: `cd <worktree> && /usr/bin/node --test tests/*.mjs`
  (glob is mandatory; `node --test tests/` alone does not work, there is no package.json yet)
- Baseline: all tests currently pass (110 pass / 0 fail) from the worktree. Keep them passing.
- Do NOT edit: skill-source/scripts/delegate.mjs, skill-source/scripts/delegate-watchdog.mjs,
  tests/test-delegate-integration.mjs, tests/test-delegate-watchdog.mjs, tests/fake-prime-agent.mjs,
  skill-source/SKILL.md  (another worker owns those files, in a sibling worktree).
- You MAY edit: skill-source/scripts/cleanup-worktrees.mjs, tests/test-cleanup-worktrees.mjs,
  plus NEW files .gitattributes, package.json, skill-source/scripts/reconcile-runs.mjs, tests/test-reconcile-runs.mjs.

## Background: verified defects (evidence from real runs, 2026-09-12/13)
`cleanup-worktrees.mjs` is a maintenance script that removes finished delegated-worktree directories.
Problems proven by inspection and a dry-run on the real machine:

1. SILENT NO-OP. `listWorktrees()` returns `[]` when the root directory does not exist, so the script
   prints "0 candidates, 0 skipped / dry-run" and exits 0. On this machine the default root is
   `C:\Project-Prime\worktrees` which does NOT exist under WSL as a Windows path, so an operator gets a
   green success while nothing was inspected. Missing root must be a hard error (exit 2) with the
   resolved root in the message.

2. WINDOWS GITDIR NOT RESOLVED UNDER WSL. Each worktree contains a `.git` FILE with
   `gitdir: C:/Project/Prime-agent-delegate/.git/worktrees/<slug>`. `mainRepoFor()` extracts that path and
   tests `existsSync(mainRepo)`; from WSL the Windows path fails, so a live worktree is classified
   `not_a_worktree` (and in another observed case the status call failed with
   `fatal: not a git repository: .../C:/Project_Codex/...`). Fix: translate a Windows drive path to its
   WSL mount before the existence check, e.g. `C:/a/b` -> `/mnt/c/a/b` (drive letter lowercased,
   backslashes -> forward slashes, collapse duplicate slashes). Add a distinct skip reason
   `gitdir_unresolvable` for the case where the gitdir points at a Windows path but no mount exists,
   separate from `not_a_worktree` (which stays for "parsed fine, but not under the worktrees root").

3. UNCONDITIONAL `git worktree prune`. `removeWorktree()` always runs `git worktree prune` in the main
   repo after a removal. That call was ALSO in the dry-run/status path failure above. `prune` deletes
   `.git/worktrees/<slug>` admin dirs for entries whose gitdir cannot be resolved. Verified on this
   machine: because the stored gitdir values are Windows paths, `git worktree prune -n -v` from WSL
   proposes removing ALL 9 live worktrees. So an unconditional prune from a Linux/WSL git is destructive.
   Fix: make prune opt-in (`--prune`) and additionally require that the caller explicitly asks for it.

4. DESTRUCTIVE `--apply` FROM A NON-WINDOWS GIT. Deleting a Windows-created worktree is only safe with
   Git for Windows. Add a platform guard: when `--apply` is passed and the resolved git is a
   Linux/WSL git (`process.platform === "linux"` OR the git executable is not a Windows one), refuse
   with exit 2 and a clear message unless the operator passes `--force`. Dry-run must stay allowed.
   Implement the detection so it is testable: a helper `isWindowsGit()` that returns false on
   `process.platform === "linux"`. In tests you can override with env `PRIME_DELEGATE_ASSUME_WINDOWS_GIT=1`
   to emulate Windows for the happy path.

5. NO COUNT FOR UNMARKED ENTRIES. `no_marker` rows are printed but never summarized. Add an unmarked
   count to the summary line (e.g. `N candidates, M skipped (K unmarked)`). Keep the existing
   `N candidates, M skipped` prefix so old greps still match.

## Also add
6. NEW `skill-source/scripts/reconcile-runs.mjs` — a maintenance command for stale delegate runs.
   - CLI: `node reconcile-runs.mjs --runs-root <dir> [--apply] [--staleness-minutes N]`
     (default runs root `C:\Project-Prime\runs`, default staleness 60 minutes).
   - A run directory (a directory containing `health.json`) is STALE when: `health.json` parses and its
     `status` is `"running"`, AND no `summary.json` exists, AND (the `pid` recorded in health, if present,
     is not alive) OR `health.updatedAt` is older than the staleness window.
     Use `process.kill(pid, 0)` in a try/catch to test liveness; treat missing/invalid pid as not alive.
   - Dry-run (default): print one line per stale run, e.g. `STALE <runId> <path> reason=<...>`, then a
     summary `N stale, M healthy`. Exit 0.
   - `--apply`: rewrite ONLY `health.json` for stale runs, setting `status` to `"abandoned"`,
     `terminalReason` to `"stale_run_reconciled"`, `failureClass` to `"process"`, `failureOwner` to
     `"environment"`, and adding `reconciledAt` (ISO timestamp) and `reconciledReason`. Preserve all
     other fields. Write atomically (write `<file>.tmp` then rename) and keep JSON 2-space indent + `\n`.
     Do NOT invent a new status constant elsewhere; `"abandoned"` is only written here.
     Never touch `summary.json` or `events.jsonl`. Print `RECONCILED <runId>` per changed run, then the
     summary. Exit 0; exit 2 on bad arguments or unreadable root.
   - Must not crash on: missing root (exit 2), unreadable/invalid `health.json` (skip as `invalid_health`),
     empty directory tree.
7. NEW `.gitattributes` at the repo root with exactly:
   ```
   * text=auto eol=lf
   ```
   (the repo has a known CRLF working-tree vs LF index mismatch that makes 4 files show a phantom
   "modified" diff; this attribute is the fix). Do not renormalize anything.
8. NEW `package.json` at the repo root:
   ```json
   {
     "name": "prime-agent-delegate",
     "private": true,
     "version": "2.0.0",
     "type": "module",
     "scripts": { "test": "node --test tests/*.mjs" }
   }
   ```
   (Read the actual delegate version from skill-source/scripts/delegate.mjs, a `DELEGATE_VERSION`
   constant, and use that exact value instead of 2.0.0 if it differs.)

## Tests you must add
- tests/test-cleanup-worktrees.mjs: keep every existing test passing, then add
  (a) missing worktrees root -> exit code 2 and the resolved root in stderr;
  (b) a worktree whose `.git` gitdir is a Windows-style `X:/...` path -> with the Linux mount present it
      resolves (use `PRIME_DELEGATE_WORKTREES_ROOT`-style env override if needed, or build the fixture so
      the translated path exists); with the mount absent -> reason `gitdir_unresolvable`, not `not_a_worktree`;
  (c) `--apply` without `--force` on Linux -> exit 2 and refuses; with env
      `PRIME_DELEGATE_ASSUME_WINDOWS_GIT=1` -> applies successfully;
  (d) prune is NOT called unless `--prune` is passed (assert the worktree admin dir survives);
  (e) the unmarked count appears in the summary line.
- tests/test-reconcile-runs.mjs (new): stale run detected in dry-run and left unchanged; `--apply`
  rewrites health.json to abandoned with the extra fields and preserves other fields; a healthy running
  run with a live pid is not touched (use the test process pid); a run with summary.json is not touched;
  invalid health.json is skipped; missing root -> exit 2.

## Definition of done
1. `cd /mnt/c/Project/Prime-agent-delegate/worktrees/cleanup-hardening && /usr/bin/node --test tests/*.mjs`
   passes with 0 failures and strictly more tests than the baseline.
2. `git status --porcelain` inside the worktree shows ONLY files you were allowed to touch.
3. Commit on branch `hardening/cleanup-worktrees` with a clear message (e.g.
   `hardening(cleanup): loud missing root, WSL gitdir resolution, opt-in prune, runs reconciler, repo hygiene`).
   Leave the worktree clean after the commit.
4. Reply to me (receiver_role='parent') with: exact commit hash, `git show --stat` summary, the final
   test counts (pass/fail), and anything you deliberately did NOT do.
