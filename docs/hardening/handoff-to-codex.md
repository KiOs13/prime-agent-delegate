# Handoff для Codex: доводка prime-agent-delegate

Дата: 2026-09-13. Проект: `C:\Project\Prime-agent-delegate` (WSL: `/mnt/c/Project/Prime-agent-delegate`).
Базовая точка: `main` = `07fdf66` (не изменён). Установленная копия НЕ изменена.

## Готовые ветки (в проекте, в отдельных worktree)

| Ветка | Worktree | Вершина | Тесты |
| --- | --- | --- | --- |
| `hardening/p0-p1-attribution` | `worktrees/delegate-hardening` | `87bd731` | 124/124 |
| `hardening/cleanup-worktrees` | `worktrees/cleanup-hardening` | `c730720` | 125/125 |

Слияние обеих веток проверено: конфликтов НЕТ, **139/139 тестов**.
Проверено на реальных данных (см. ниже).

## Как применить (рекомендуемый путь)

```powershell
cd C:\Project\Prime-agent-delegate
git merge --no-edit hardening/p0-p1-attribution
git merge --no-edit hardening/cleanup-worktrees
node --test tests/*.mjs
```

## Как применить (один патч)

`docs/hardening/hardening-COMBINED.patch` — единый дифф (13 файлов, 1634+/133-), снятый с
проверенного слитого дерева. Проверен: `git apply --cached --check` проходит.

```powershell
git apply --cached docs/hardening/hardening-COMBINED.patch
git checkout -- .            # materialize from the index
```

ВАЖНО: обычный `git apply <patch>` в рабочем дереве НЕ пройдёт — checkout имеет CRLF,
патчи в LF. Используйте `--cached`, либо `git -c core.autocrlf=false apply --ignore-whitespace`.

Отдельные патчи по веткам: `docs/hardening/hardening-A-delegate-runtime.patch`,
`docs/hardening/hardening-B-cleanup.patch`.

## Что изменено

### Ветка A (`87bd731`) — runtime делегирования

Файлы: `skill-source/scripts/delegate.mjs`, `skill-source/scripts/delegate-watchdog.mjs`,
`skill-source/SKILL.md`, `tests/fake-prime-agent.mjs`, `tests/test-delegate-integration.mjs`,
`tests/test-record-outcome.mjs`.

1. **P0 — прерывание больше не теряет правки.** `finalize()` всегда снимает состояние
   дерева: `summary.worktreeDiff`, `summary.worktreeChangedPaths`, пишет `candidate.patch`,
   ставит `summary.partialWorktreePreserved`. Дерево не откатывается.
   Контракт SIGINT сохранён: `status: failed`, `terminalReason: interrupted`,
   `failureClass: process`, `failureOwner: environment` (тест `:1057` не сломан).
2. **P0 — `protocol` у прерванных прогонов** пересчитывается в `finalize`, а не остаётся нулевым.
3. **P1 — ложные `protocol_incomplete`.** `evaluateProtocol` принимает несколько
   сбалансированных циклов агента (auto-retry, compaction, автопродолжения) вместо
   «ровно одного». Добавлены `protocol.incompleteReasons[]`, `agentCycles`, `lastEventType`,
   счётчики ретраев/compaction.
4. **P1 — атрибуция ошибок провайдера.** Парсятся `auto_retry_start`/`auto_retry_end`/`compaction_*`.
   Если последний ретрай провален: `terminalReason: provider_error`, `failureClass/failureOwner: provider`,
   `summary.providerFailure`. **Повтор намеренно не выполняется** (вид остаётся `failed`,
   `restartCount 0`) — рантайм уже исчерпал свой бюджет ретраев; это сохраняет контракт теста `:718-729`.
5. **P1 — watchdog'и бюджета.** `--stall-tool-calls N` → `stall_no_change`
   (`no_progress`/`prime_agent`); `--max-total-tokens N` → `token_budget_exhausted`
   (`budget`/`delegate_skill`). Токены пишутся всегда: `totalTokens`, `tokenUsage`, `lastTurnTokens`.
   По умолчанию оба выключены (0).
6. **P2 — CRLF-устойчивость.** Сравнение по множествам путей из porcelain + проба реальных
   изменений через `diff --ignore-cr-at-eol --numstat -z`. Подводный камень: git 2.34
   игнорирует `--ignore-cr-at-eol` в `--name-only`, нужен `--numstat`.
7. **Test hygiene** — фикстуры удаляются в `after()`.

### Ветка B (`c730720`) — cleanup и гигиена репозитория

Файлы: `skill-source/scripts/cleanup-worktrees.mjs`, `skill-source/scripts/reconcile-runs.mjs` (новый),
`tests/test-cleanup-worktrees.mjs`, `tests/test-reconcile-runs.mjs` (новый),
`.gitattributes` (новый), `package.json` (новый).

1. Отсутствующий корень worktree → exit 2 с явным сообщением (раньше — молча «0 кандидатов»).
2. Windows-путь `gitdir` (`C:/...`) транслируется в `/mnt/<drive>/...`; новый код `gitdir_unresolvable`.
3. `git worktree prune` только по явному `--prune`; `--apply` на не-Windows git отклоняется
   без `--force` (переменная `PRIME_DELEGATE_ASSUME_WINDOWS_GIT=1`). Это защита от удаления
   админ-каталогов ЖИВЫХ worktree.
4. Новый `reconcile-runs.mjs` — помечает зависшие прогоны (`running` + мёртвый процесс,
   нет `summary.json`) как `abandoned` в `health.json`; dry-run по умолчанию.
5. `.gitattributes` = `* text=auto eol=lf`; `package.json` с `"test": "node --test tests/*.mjs"`.
6. Test hygiene — Windows-фикстуры теперь создаются в `C:\tmp`, а не в корне диска,
   и удаляются в `after()`.

## Доказательства (реальные данные)

1. **Replay 69 реальных `events.jsonl`** из `/mnt/c/Project-Prime/runs` через новый
   `evaluateProtocol`: старая логика считала «incomplete» 16 прогонов; теперь проходят ровно
   **3 известных ложных срабатывания** (`default/default/dbe6913e-*`,
   `nmon-pro-agent-1.2.0/windows-optimization-implementation/dependencies`,
   `opencodex/release-242-243`). Остальные 13 — действительно оборванные потоки.
   У `dbe6913e` теперь определяется `provider_error` (3 ретрая, `MissingSessionID`).
2. **Реальный E2E** нового лаунчера с настоящим `prime-agent 0.9.4`: `completed`,
   `protocolComplete: true`, записано **20 367** реальных токенов.
3. **CRLF до/после на одном репозитории**: старый код → отказ
   `--require-change requires a clean delegated worktree`; новый → прогон идёт,
   фантомного `worktreeDiff` нет.
4. **Слияние**: 139/139 тестов, мусора после прогона нет.

## Известный плавающий тест (НЕ регрессия)

`SIGINT finalizes the run as interrupted with full artifacts` иногда падает (~1 из 6).
Воспроизведён на базовом `07fdf66` в чистом дереве — дефект существовал до этих правок.

## Что осталось для доводки

1. Слияние веток в `main` и установка в `C:\Users\User\.codex\skills\prime-agent-delegate`.
2. Проверка `cleanup-worktrees.mjs` **Windows-git** на стороне Windows (под WSL он теперь
   корректно отказывается).
3. Браузерная/UI проверка — только на Windows.
4. Backlog вне этих веток: commit-graph в `nMon_1.9_New-UI`; реестр worktree; кандидат
   `adaptive-fidelity` (4 файла); зависшие `health.json` (2 прогона) — можно применить
   `reconcile-runs.mjs`; renormalize по `.gitattributes`.

## Отчёты

- `docs/hardening/hardening-summary-ru.md` — сводка реализации (RU)
- `docs/hardening/improvements-ru.md` — план улучшений (RU)
- `docs/hardening/runs-analysis-0912-0913-ru.md` — анализ прогонов 12–13 сентября (RU)
