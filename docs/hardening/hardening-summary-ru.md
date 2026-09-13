# Улучшения prime-agent-delegate: реализация выполнена

Дата: 2026-09-13. База: коммит `07fdf66` (main). Правки — в отдельных git-worktree внутри
`C:\Project\Prime-agent-delegate`, основной checkout и установленная копия НЕ изменялись.

## Что сделано

### Ветка A — `hardening/p0-p1-attribution`
worktree: `worktrees/delegate-hardening`
commit: **3ceec94** (3 файла в последнем коммите; всего 6 файлов)
тесты: **124 pass / 0 fail** (было 110)

| # | Дефект | Исправление |
| --- | --- | --- |
| P0-1 | Прерывание теряло незакоммиченные правки воркера: `worktreeDiff=null`, патча нет | `finalize()` теперь всегда снимает состояние дерева: `worktreeDiff`, `worktreeChangedPaths`, `candidate.patch`, флаг `partialWorktreePreserved`. Дерево не откатывается. Контракт SIGINT не изменён (`failed` / `interrupted` / `process` / `environment`) |
| P0-2 | У прерванных прогонов `protocol` в summary был полностью нулевой | `finalProtocol` пересчитывается из накопленных событий в момент `finalize` |
| P1-1 | Ложные `protocol_incomplete`: требовался ровно 1 цикл агента | Баланс вместо «ровно одного»: `agentStartCount === agentEndCount >= 1`, `sessionCount >= 1`. Добавлен `protocol.incompleteReasons[]`, `agentCycles`, `lastEventType` |
| P1-2 | Ошибка провайдера приписывалась воркеру | Парсятся `auto_retry_start` / `auto_retry_end` / `compaction_*`. Если последний ретрай провален → `terminalReason: provider_error`, `failureClass/failureOwner: provider`, `summary.providerFailure`. Повтор НЕ выполняется: Prime уже исчерпал свой бюджет ретраев |
| P1-3 | Не было пост-измененческого watchdog'а; расход токенов невидим | `--stall-tool-calls N` → `stall_no_change` (`no_progress` / `prime_agent`); `--max-total-tokens N` → `token_budget_exhausted` (`budget` / `delegate_skill`). Итоги токенов пишутся всегда: `totalTokens`, `tokenUsage`, `lastTurnTokens` |
| P2-1 | CRLF-шум фантомно считался изменением и блокировал `--require-change` | Сравнение по множествам путей из porcelain + проба реальных изменений через `diff --numstat -z --ignore-cr-at-eol`. Замечание: git 2.34 игнорирует `--ignore-cr-at-eol` в `--name-only`, поэтому нужен `--numstat` |

### Ветка B — `hardening/cleanup-worktrees`
worktree: `worktrees/cleanup-hardening`
commit: **39d5e1d** (4 файла в последнем коммите; всего 6 файлов)
тесты: **125 pass / 0 fail**

| # | Дефект | Исправление |
| --- | --- | --- |
| P2-2 | `cleanup-worktrees.mjs` под WSL молча возвращал «0 кандидатов» | Несуществующий корень → exit 2 с сообщением |
| P2-3 | Windows-путь `gitdir` (`C:/...`) не разрешался под WSL; классификация ошибок | Трансляция `X:/a/b` → `/mnt/<drive>/a/b`; чтение через `git --git-dir <admin> --work-tree <path>`; новый код `gitdir_unresolvable` |
| P2-4 | Безусловный `git worktree prune` удалял админ-каталоги ЖИВЫХ worktree | `prune` только по явному `--prune`; предупреждение на не-Windows; `--apply` на Linux отклоняется без `--force` |
| P2-5 | Зависшие прогоны со `status: running` | Новый `scripts/reconcile-runs.mjs` (`--runs-root`, dry-run по умолчанию, `--apply`) помечает их `abandoned` в `health.json` |
| P2-6 | Нет `.gitattributes` / `package.json` | `.gitattributes` = `* text=auto eol=lf`; `package.json` с `"test": "node --test tests/*.mjs"` |

## Проверки на реальных данных

1. **Replay 69 реальных `events.jsonl`** новым `evaluateProtocol`:
   - было «incomplete»: 16 прогонов;
   - стало «complete»: **3** — именно известные ложные срабатывания
     (`dbe6913e` dependencies, `windows-optimization-implementation/dependencies`,
     `release-242-243`);
   - остальные 13 остались incomplete — это действительно оборванные потоки.
   - У `dbe6913e` теперь определяется `provider_error` (3 ретрая, `MissingSessionID`).
2. **Реальный E2E-прогон** нового лаунчера с настоящим `prime-agent 0.9.4`:
   `completed`, `protocolComplete: true`, **20 367** реальных токенов записаны в `tokenUsage`.
3. **CRLF до/после на одном и том же репозитории**:
   старый код → `--require-change requires a clean delegated worktree` (отказ);
   новый код → прогон идёт, `worktreeDiff` отсутствует (фантомных изменений нет).
4. **Слияние веток** в отдельном дереве: конфликтов нет, **139 / 139 тестов проходят**.

## Изменённые файлы

Ветка A: `skill-source/scripts/delegate.mjs`, `skill-source/scripts/delegate-watchdog.mjs`,
`skill-source/SKILL.md`, `tests/fake-prime-agent.mjs`,
`tests/test-delegate-integration.mjs`, `tests/test-delegate-watchdog.mjs`.

Ветка B: `skill-source/scripts/cleanup-worktrees.mjs`, `skill-source/scripts/reconcile-runs.mjs` (новый),
`tests/test-cleanup-worktrees.mjs`, `tests/test-reconcile-runs.mjs` (новый),
`.gitattributes` (новый), `package.json` (новый).

Патчи: `/home/user/hardening-A-delegate-runtime.patch`, `/home/user/hardening-B-cleanup.patch`.

## Что НЕ сделано (нужно отдельное подтверждение)

1. Слияние веток в `main` — не выполнялось.
2. Установка в `C:\Users\User\.codex\skills\prime-agent-delegate` — не выполнялась.
3. Проверка через браузерный UI — возможна только на Windows.
4. Отложено: префиксный `--probe-provider`, починка commit-graph в nMon_1.9_New-UI,
   реестр worktree, кандидат `adaptive-fidelity`, дрейф nMon.

## Известный плавающий тест (не мой)

`SIGINT finalizes the run as interrupted with full artifacts` иногда падает (~1 из 6).
Воспроизведён на базовом коммите `07fdf66` в чистом дереве — дефект существовал до правок.


## Дополнительно: уборка временных папок (по замечанию пользователя)

Причина появления ~54 папок в корне `C:\` (`prime-cleanup-*`, `pd-*`):
тесты ветки B создавали фикстуры через
`mkdtempSync(join(found.mount, "prime-cleanup-"))`, то есть прямо в корне
смонтированного диска `C:\`, и никогда их не удаляли. `pd-*` — временные
каталоги моих ручных проверок (WSL-трансляция, `prune`, Windows-gitdir).

Исправлено:
- все фикстуры регистрируются и удаляются в хуке `after()`;
- Windows-фикстуры создаются в `<mount>/tmp`, то есть в `C:\tmp` (по указанию пользователя),
  а не в корне диска;
- тот же дефект устранён в `test-reconcile-runs.mjs` и `test-record-outcome.mjs`
  (последний вообще не убирал за собой);
- в ветке A тесты больше не копят каталоги в `/tmp`.

Проверено: полный прогон обоих наборов больше не оставляет ни одной папки.
Существующий мусор удалён: 54 папки в `C:\` (2.5 МБ). Папки в `C:\tmp`
(142 шт.) — от прошлых сессий (август), не трогались.
