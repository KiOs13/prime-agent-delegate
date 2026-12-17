---
name: prime-agent-delegate
description: Delegate bounded implementation, prototyping, investigation, or testing to Prime Agent in Ubuntu WSL, then independently review and correct the candidate result as Codex.
---

# Prime Agent Delegate

Use `/usr/bin/prime-agent` in the local `Ubuntu` WSL distribution. Reuse its
current configuration and credentials. Do not install, update, log out, or
expose credentials. Prime Agent `0.10.8` is the verified runtime.

## Authority

Codex owns user intent, work-package decomposition, mode selection, review,
corrections, integration, commits, and production actions. Prime output is a
candidate result. A failed or unusable delegation causes Codex takeover.

Delegate useful bounded primary work by default. Codex selects:

- `implement`: autonomous changes in an isolated clean worktree;
- `prototype`: a bounded draft, autonomous when files may change;
- `investigate`: single-shot read-only analysis.

Statistics may improve task packaging but never disable delegation.

## Workflow

1. Inspect repository rules, Git state, and required checks.
2. Stage task context (see "Task context" below): exact guard strings, excerpts, or a
   recon list of the files the worker must read. Write the task so the first edits do not
   depend on broad exploration.
3. Run the installation check:

```powershell
node <skill-dir>\scripts\delegate.mjs --check
```

4. Write a self-contained task with scope, constraints, gates, and:
   `Do not commit. Work only inside the supplied cwd.`
5. For edits, create a separate `codex/prime-agent-<slug>` worktree under
   `C:\Project-Prime\worktrees\<project>\<slug>`, where `<project>` is the
   repository directory name. Use LF checkout defaults for fresh Windows worktrees:

```powershell
git -c core.autocrlf=false -c core.eol=lf worktree add -b codex/prime-agent-<slug> "C:\Project-Prime\worktrees\<project>\<slug>" <base-ref>
```

   The `-c` settings apply only to creation; `.gitattributes` still takes
   precedence. This avoids CRLF-only differences when WSL and Windows have
   different `core.autocrlf` settings. Do not normalize existing files or
   ignore real diffs to pass the clean-tree check. Never let Prime and Codex
   edit the same worktree concurrently. This repository ships a
   `.gitattributes` with `* text=auto eol=lf` so a Windows checkout stays
   LF; the launcher also compares worktree states as parsed path sets and
   ignores CR-at-EOL-only differences, so an accidental CRLF checkout no
   longer fails `--require-change`.
6. Keep the task file outside the delegated worktree, under
   `C:\Project-Prime\runs\<project>\` next to that project's run folders
   (for example `C:\Project-Prime\runs\Prime-agent-delegate\smoke-task.md`),
   or under ignored `.codex/` in the repository.
7. Generate the WSL command:

```powershell
node <skill-dir>\scripts\delegate.mjs --prepare-command `
  --cwd <absolute-windows-worktree-path> `
  --prompt-file <absolute-windows-task-file> `
  --out-dir <absolute-windows-output-directory>
```

The generated command always stores run artifacts outside the delegated
worktree. By default `--prepare-command` resolves the output directory to
`C:\Project-Prime\runs\<project>\<threadId>\<runId>` and passes it to the
launcher as an explicit `--out-dir` together with the matching `--run-id`.
Pass `--project-id <id>` to group runs by repository directory name and
`--thread-id <id>` to group runs by Codex thread; without them the path uses
the `default` segment. An explicit `--out-dir` on `--prepare-command` still
overrides this location.

8. Run the emitted command with `wsl bash -lc`.
9. Read `summary.json` and `audit-summary.json` first. Query `events.jsonl` only
   with targeted filters when compact evidence is insufficient. Check
   `summary.protocolComplete` together with `summary.protocol.incompleteReasons`,
   and treat `summary.providerFailure` as provider cause, not worker cause. When
   `summary.partialWorktreePreserved` is true, review the preserved
   `candidate.patch` before discarding the run.
10. Prime may run focused checks for its bounded change, but must leave the full
   integration and regression suites to Codex after the worker session exits.
11. Inspect the complete diff and rerun every acceptance check independently.
12. Accept, fix, partially reuse, or reject the result. Commit only after Codex
    verification and user authorization.

## Acceptance environment

The delegated worktree lives on a Windows drive through WSL (`/mnt/c/...`).
Windows processes launched from that cwd resolve WSL `/tmp` as `C:\tmp`, so a
test that spawns `powershell.exe` with a file from `os.tmpdir()` fails with a
missing `C:\tmp\...` path even when the code is correct.

- Run acceptance commands with the Node runtime the tests were written for:
  tests with Windows probes under `node.exe`, pure source tests under `node`.
- Before classifying a focused-check failure, compare the candidate with the
  pre-change baseline under the same runtime and cwd. If needed, rerun both
  from an ext4 cwd (for example `/tmp/...`) or under `node.exe`.
- A `C:\tmp\...ps1 not found` parser-probe error alone does not prove an
  environment failure; record it as an environment limitation only when the
  controlled rerun and baseline comparison confirm that cause.
- Cross-check worktree file mtimes against `startedAt`/`finishedAt` in
  `summary.json` (`run.startedAt`/`run.finishedAt` in `audit-summary.json`):
  edits after the run bypass `unauthorized_change` and must be attributed
  manually before acceptance.

## Task context

Every unknown the worker must resolve by reading the repository costs model turns.
Move host knowledge into the task before delegating:

- Put exact strings the worker must assert or reproduce (guard lines, identifiers,
  current wording) directly into the task file.
- List the allowed files with a one-line reason each, and order the steps so cheap
  document edits land before source-dependent assertions.
- For repeated task families, keep a recon script next to the task file that prints
  the needed excerpts in one deterministic command, and name it as the expected first
  tool call.

For runs that need sealed, auditable context, pass repeatable `--stage-context
<windows-path>[@<start>-<end>]` flags. The launcher copies each source into
`<run-dir>/context/`, records a sha256 manifest, and instructs the worker to batch-read
that directory first and treat it as the authoritative view of those sources. Use
`--no-staged-context` to opt out for a single run. Staged context is an audit snapshot,
not live repository state: generate it from a fresh worktree immediately before launch.

Task delivery is selected automatically: tasks whose text is at most
`--inline-task-bytes <N>` UTF-8 bytes (default 1024, range 200-8192) ship inline in
the wire prompt; anything larger goes through task parts. Raise
`--task-part-bytes <N>` (default 600, range 200-8192) only after one verified live
run on the target configuration, and confirm the checksum gate below passed.

Integrity gate for split delivery: the parts manifest records `taskSha256` of the
full task, and the worker instruction requires `cat <parts in order> | sha256sum` to
match it before any edit; a mismatch must be reported as `task_integrity_mismatch`
without changing files. `summary.transport.taskSha256` records the expected digest
for run audits.

Tools-enabled inline delivery carries a truncation guard: the wire prompt declares
a run-unique expected token before the task and ends with the matching `TASK END
MARKER: <hex>` line. If the final line is missing or altered, the worker reports
`task_integrity_mismatch`; the launcher retries once through SHA-256-verified task
parts, but only while the worktree still matches its baseline. `--no-tools` remains
inline-only on Prime Agent 0.9.x because it cannot read task parts; Prime Agent
0.10 removed that flag and the launcher refuses `--no-tools` explicitly there.
The audit artifact `worker-prompt.md`
intentionally stays without the marker (wire-only rule).

## Modes

Read-only investigation uses the default single-shot mode and explicitly
forbids edits. The launcher compares the final Git state with the launch
baseline and fails with `read_only_violation` if Prime changes the worktree.

Implementation uses:

```text
--autonomous
--require-change
--autonomous-gate <deterministic-command>
--allow-change <repo-relative-path>
--delegation-mode implement
```

Repeat `--allow-change` for each permitted file. Prototype mode uses
`--delegation-mode prototype`; use autonomous gates whenever it may edit.

Prime process control uses RPC stdin by default, so the initial instruction
never enters argv or a shell command. The launcher performs a `get_state`
handshake, records a synthetic session header with Prime's real session id,
sends one prompt command, and closes stdin. Use `--transport cli` only as a
compatibility fallback.

Prime's downstream CCR can replace user messages even when RPC delivery is
byte-perfect. Tools-enabled runs ship short tasks inline (see "Task context" for the
threshold and integrity gate) and larger tasks through
`task-parts/manifest.json`; RPC or CLI then carries only the short manifest
instruction directing Prime to batch-read all task parts, verify the stitched
checksum, and only then execute. On Prime Agent 0.9.x `--no-tools` cannot read
files, so it stays inline-only and is limited to effective prompts of at most
`--inline-task-bytes` UTF-8 bytes. On 0.10+ the flag is unsupported and the
launcher fails with an explicit error before spawning Prime; use a
tools-enabled run there.

Optional metadata:

```text
--task-id <id>
--work-package-id <id>
--task-type implementation|investigation|testing|prototype
--delegation-mode implement|prototype|investigate
--transport rpc|cli
--task-part-bytes <200-8192>
--inline-task-bytes <200-8192>
--stage-context <windows-path>[@<start>-<end>] (repeatable)
--no-staged-context
```

## Run storage

Run artifacts are stored outside the delegated worktree:

```text
C:\Project-Prime\runs\<project>\<threadId>\<runId>\
```

The `--prepare-command` step resolves this path automatically, so run output
never pollutes Git state and never depends on repo-local ignore rules. Do not
store Prime run artifacts under `.codex/visualizations`; that directory is for
rendered artifacts, not delegation history.

Each run retains:

- `events.jsonl`, `stderr.log`, and `worker-prompt.md`;
- `health.json`, `summary.json`, and `audit-summary.json` (enriched with tool call stats `totalToolCalls`, `failedToolCalls`, read/write split, and `toolCallsBeforeFirstEdit`);
- `run-manifest.json`;
- split `task-parts/` with a `taskSha256` integrity manifest for content above the
  inline threshold;
- staged `context/` with `manifest.json` when `--stage-context` was used;
- `codex-outcome.json` after Codex review.

Semantic-compact capture preserves complete terminal messages, tool results,
turns, session metadata, and `agent_end`; only streaming deltas are omitted.
These are source artifacts for later user-controlled Hermes conversion. The
skill does not convert sessions, call `/refine`, or maintain a Hermes queue.

Record the final Codex result separately:

```powershell
node <skill-dir>\scripts\record-outcome.mjs `
  --run-dir <absolute-run-directory> `
  --verdict ACCEPTED `
  --prime-value HIGH
```

When a run terminates, the launcher writes a completion marker
`.prime-task-complete.json` into the delegated worktree. After Codex has
integrated or discarded the result, remove the worktree with the cleanup
command of your choice; the marker makes completed worktrees safe to identify
and delete in bulk.

## Cleanup

Identify and remove stale delegated worktrees:

```powershell
node <skill-dir>\scripts\cleanup-worktrees.mjs `
  [--project <name>] [--min-age-hours <N>] [--apply] [--prune]
  [--delete-branches] [--report-unmarked]
```

A worktree is a cleanup candidate only when all of these hold:

- `.prime-task-complete.json` exists with a valid `runId` and `finishedAt`;
- the marker is at least `--min-age-hours` old (default 168 = 7 days);
`git status --porcelain` in the worktree shows nothing except the marker
itself.

The script scans `C:\Project-Prime\worktrees\<project>\<slug>` and never
touches worktrees without a marker, with any Git diff beyond the marker, with
an invalid marker, or whose main repository cannot be verified. Dry-run is the
default and prints a candidate table; pass `--apply` to delete. Branch
deletion requires the explicit `--delete-branches` flag and uses only
`git branch -d` (merged-only); unmerged branches stay with a warning.
Always review the dry-run output before `--apply`.

Run this script with **Windows Git** (the same Git that registered the
worktrees). Under WSL/Linux Git:

- the recorded `gitdir` for each worktree is a Windows path
  (`C:/Project/.../.git/worktrees/<slug>`), which Linux Git cannot follow;
- `git worktree prune` then proposes removing every live worktree's admin
  directory.

Therefore `--apply` refuses to run on a non-Windows Git unless `--force` is
passed, and `git worktree prune` only runs with the explicit `--prune` flag.
A missing worktrees root now exits 2 instead of reporting a silent empty run,
and an unresolvable `gitdir` is reported as `gitdir_unresolvable` instead of
being skipped. Use `--report-unmarked` to list worktrees with no completion
marker (these are never deleted). A run that is `running` with a dead process
and no `summary.json` is reported as stale; use
`node <skill-dir>\scripts\reconcile-runs.mjs --runs-root <dir>` (dry-run by
default, `--apply` marks such runs `abandoned` in `health.json` only).

## Watchdog

Defaults:

| Option | Default |
| --- | ---: |
| `--timeout-ms` | 1800000 |
| `--startup-grace-ms` | 90000 |
| `--idle-timeout-ms` | 300000 |
| `--max-infra-restarts` | 1 |
| `--restart-delay-ms` | 5000 |
| `--no-change-timeout-ms` | 600000 (RPC: starts at prompt acceptance; CLI: at the first valid event) |
| `--no-change-max-tool-calls` | 80 |
| `--repeated-tool-failure-limit` | 8 |
| `--runaway-turns-limit` | 2 (0 = disabled) |
| `--stall-tool-calls` | 0 (disabled) |
| `--max-total-tokens` | disabled |
| `--task-part-bytes` | 600 |
| `--inline-task-bytes` | 1024 |
| `--autonomous-max-continuations` | 3 |
| `--autonomous-max-turns` | disabled |
| `--autonomous-max-tokens` | 1000000 |

Only startup silence, idle silence, or nonzero exit before the first valid event
may receive a bounded infrastructure restart. Code, gate, protocol, timeout,
configuration, and changed-worktree failures do not retry.
The launcher also stops eight consecutive identical failed tool
completions as `repeated_tool_failure` (`tool_loop`, owned by `prime_agent`)
while preserving the partial worktree.
`--runaway-turns-limit <N>` stops the run after N consecutive turns that
ended with `stopReason: "length"`, produced no tool call, and emitted no
non-empty assistant text (`runaway_turns`, `provider`-owned, no restart,
partial worktree preserved). `0` disables this watchdog.
SIGINT/SIGTERM received by the launcher finalize the run immediately as
`status: "failed"`, `terminalReason: "interrupted"`, kill the worker process
tree, and write the full artifact set (summary, audit, run manifest,
terminal health) — no stale `running` health.json is left behind.
An interrupted or killed run also keeps its unfinished edits: the launcher
captures `summary.worktreeDiff` plus `summary.worktreeChangedPaths`, writes
`candidate.patch`, and sets `summary.partialWorktreePreserved`. The worktree
itself is never reverted. Apply the patch with
`git apply --binary candidate.patch` from the delegated cwd; untracked files are
listed in the patch header, not included. `summary.protocol` is recomputed at
finalize time, so interrupted runs no longer report an all-zero protocol.
`--stall-tool-calls <N>` stops a run that has already changed the worktree but
then spends N consecutive tool calls without a further change
(`stall_no_change`, `no_progress`, owned by `prime_agent`, no restart). `0`
disables it. `--max-total-tokens <N>` stops the run when the summed
`turn_end.message.usage.totalTokens` reaches N (`token_budget_exhausted`,
`budget`, owned by `delegate_skill`). Token totals are always recorded in
`summary.totalTokens`, `summary.tokenUsage` and `summary.lastTurnTokens`
even when the limit is unset.
Provider auto-retries are parsed from `auto_retry_start`/`auto_retry_end`. When
the last retry fails and the run cannot continue, the outcome is attributed to
the provider (`terminalReason: "provider_error"`, `failureClass: "provider"`,
`failureOwner: "provider"`, `summary.providerFailure`) instead of being blamed
on the worker. This outcome is not restarted: Prime already exhausted its own
retry budget. A balanced event stream may contain several agent cycles
(auto-retries, compaction, autonomous continuations); completeness requires
balanced agent cycles and counter-`0` open turns/tools, not exactly one cycle.
`summary.protocol.incompleteReasons` lists why an incomplete stream was refused.
Worktree comparison is line-ending tolerant: the launcher compares parsed
porcelain **path sets** and ignores CR-at-EOL-only differences, so a CRLF
working tree over LF blobs (a Windows checkout) is not reported as a change and
does not block `--require-change`.
`--require-change` is also checked by the launcher at process completion; exit
0 without a worktree change fails as `required_change_missing`.
`--autonomous-max-turns <N>` is an optional explicit guard. When set, the
launcher independently counts `turn_start` events and stops the first turn
beyond the limit as `max_turns_exhausted`, preserving any partial diff. When
omitted, the other time, progress, tool-loop, token, and gate watchdogs remain
active without a launcher turn-count limit.
At child completion, every changed Git path is also checked exactly against
all `--allow-change` values. Any extra path fails as `unauthorized_change`
without deleting the partial worktree.

Before accepting an otherwise successful autonomous run, the launcher reruns
the explicit gates in the delegated cwd, under the remaining overall deadline.
Use deterministic, repeatable checks: Prime may have already run them. RPC exit
0 alone does not prove Prime's gates passed. A failed final check produces
`autonomous_gate_failed`; `summary.finalGates` records bounded, redacted evidence.
Final Git checks include any files changed by these verification commands.

Check an existing run without starting Prime:

```powershell
node <skill-dir>\scripts\delegate.mjs --status-dir <absolute-run-directory>
```

Exit code 0 means the recorded state is healthy and non-stale.

## Boundaries

- Never delegate production deployment, release publication, secrets,
  credential changes, destructive cleanup, or final security judgment without
  explicit authorization for that exact action.
- `--allow-change` is validation, not a security sandbox.
- Do not pass secrets in task files or command lines.
- Do not report success from exit code or assistant text alone.
- Do not load full event trajectories into Codex context by default.
- Do not ask Prime to repair launcher Git context.
- Do not use the modified skill to prove itself before source verification.
