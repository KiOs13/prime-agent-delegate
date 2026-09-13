# Prime-agent-delegate: нужны ли улучшения? (аудит 2026-09-13, только чтение)

Репозиторий: /mnt/c/Project/Prime-agent-delegate (HEAD 07fdf66), установленная копия
/mnt/c/Users/User/.codex/skills/prime-agent-delegate (md5 совпадает с skill-source).
Тесты: `node --test tests/*.mjs` -> 110 pass / 0 fail.
Данные: 70 прогонов в C:\Project-Prime\runs (50 completed, 5 protocol, 3 process, 3 gate, 2 no_progress, 2 contract, 2 provider, 1 spawn, 1 timeout, 1 prime_limit).

Ответ: да, нужны. Ниже список с доказательствами, по приоритету. Изменения репозитория не вносились.

## P0. Потеря результата

### 1. Прерывание не сохраняет кандидатный diff и врёт протоколом
- `onInterruptSignal` (delegate.mjs:1686-1710) вызывает `finalize(STATUS.FAILED, ..., "interrupted_by_sigterm")` без 4-го аргумента `worktreeDiff`.
- У всех 3 прерванных прогонов в summary.json ключа `worktreeDiff` нет вовсе:
  - nMon_1.9_New-UI/adaptive-fidelity/run (2026-09-13T12:26:35Z, убит SIGTERM): 4 изменённых файла (+212/-24), кандидат восстанавливали вручную.
  - opencodex/legacy-outbound (2026-09-07), Prime-agent-delegate/v1.1.1-installed-smoke-20260906 (2026-09-05).
- `finalProtocol` присваивается только в ветке закрытия процесса (delegate.mjs:1263-1274), поэтому при interrupt он остаётся нулевым снимком (delegate.mjs:757). Факт: run-manifest.json того же прогона: `protocolEvidence` = все нули, `refineSourceAvailable: false`, `primeEventSchemaVersion: null`; при этом events.jsonl содержит session=1, 77 turn_start/77 turn_end, 2 agent_start/1 agent_end, 74 tool_execution_start.
- Из-за нулевого `sessionCount` лучший материал для /refine помечен как непригодный.

Предложение: (a) считать porcelain в пути finalize и всегда писать `worktreeDiff`; (b) пересчитывать `evaluateProtocol(attemptProtocol)` перед записью summary (иначе protocolEvidence врёт); (c) складывать в outDir `candidate.patch` (`git diff --binary` + список untracked) всегда, когда diff непустой; (d) при interrupt эмитить синтетические `turn_end`/`agent_end` для незакрытых ходов.

## P1. Неверная атрибуция и слепые зоны

### 2. Protocol-вердикт слишком жёсткий и назначает не того виновника
- `evaluateProtocol` (delegate-watchdog.mjs:166-176) требует ровно `sessionCount===1 && agentStartCount===1 && agentEndCount===1`.
- Легитимные циклы Prime ломают правило:
  - opencodex/release-242-243 (2026-09-06T10:22:36Z): agent_start=2/agent_end=2 после `compaction_end`; ходы 38/38, тулы 37/37 — всё сбалансировано, но `complete:false`.
  - default/default/dbe6913e-... (2026-09-09T20:41:44Z) и nmon-pro-agent-1.2.0/.../dependencies (2026-09-09T15:56:40Z): agent 4/4 из-за `auto_retry_start` x3; в событиях `auto_retry_end {success:false}` с ошибкой провайдера 400 `MissingSessionID` (Console Go / opencodex).
- Итог: 5 прогонов помечены `failed/protocol/prime_agent`, из них только 2 настоящие обрывы (opencodex/ws-quota-242-243: 26 tool start / 25 end; adaptive-fidelity/fix-run: turn 10/9). Два прогона — отказ провайдера с неверным владельцем.
- `protocolEvidence` не содержит причин неполноты, поэтому оператор не видит, какое условие сломалось.

Предложение: (a) заменить правило на `agentStartCount === agentEndCount >= 1` (+ баланс ходов/тулов, как сейчас); (b) детектировать `auto_retry_end{success:false}`/provider-error и ставить `failureClass=provider`, `failureOwner=provider`, reason `provider_error`; (c) добавить `incompleteReasons: [...]` в protocolEvidence.

### 3. Нет ограничения на «активную, но непродуктивную» работу
- Прогон #6: 77 ходов, 74 tool-вызова, 18 минут, сумма `usage.totalTokens` по turn_end = 4 011 257. Остановлен вручную `kill -TERM 10112`.
- Ни один сторож не сработал:
  - `no_change_progress` навсегда выключается после первого изменения (delegate.mjs:912 `!health.changeDetectedAt`; armNoChangeTimer 1048-1052). В #6 изменение найдено в 12:30:29Z, дальше ещё 64 вызова.
  - `repeated_tool_failure` считает только идентичные *неуспешные* завершения; в #6 failedToolCalls=0, точных дублей аргументов почти нет (73 уникальных из 74).
  - `runaway_turns` требует `stopReason === "length"` И 0 tool-вызовов И пустой текст (delegate-watchdog.mjs:441-453) -> `runawayTurnsObserved=0` при лимите 2.
  - `autonomousMaxTokens=1000000` только передаётся Prime; launcher его не считает, и Prime не остановился.
- Токены вообще не попадают в summary.json / audit-summary.json — стоимость прогона ревьюеру не видна.

Предложение: (a) `--max-total-tokens` — launcher-side бюджет по сумме `usage` из turn_end; (b) писать суммарные токены (и по попыткам) в summary/audit; (c) `--stall-tool-calls N` — N вызовов подряд без изменения worktree после первого change (в #6 таких 18 подряд после последней записи в 12:40:44Z); (d) для `--autonomous` прогонов ввести конечный дефолт `--autonomous-max-turns`.

## P2. Гигиена запусков и worktree

### 4. cleanup-worktrees.mjs
- Дефолтный `WORKTREES_ROOT = C:\Project-Prime\worktrees` под WSL даёт «0 candidates, 0 skipped» и код 0 — молчаливый no-op вместо ошибки; реально в каталоге 15 worktree.
- 3 worktree падают с `git_status_failed` (`fatal: not a git repository: .../C:/Project_Codex/...`), потому что скрипт не резолвит Windows-путь из `gitdir` (в delegate.mjs для этого есть `windowsPathToWslPath`).
- `git worktree prune` (cleanup-worktrees.mjs:133) выполняется безусловно после удаления и чистит *все* prunable записи. Из WSL `git worktree prune -n -v` по репозиторию nMon предлагает удалить все 9 записей, включая живые (их `.git/worktrees/<slug>/gitdir` содержит `C:/...`, Linux git его не резолвит). Один успешный `remove` -> снос административных данных живых worktree.
- `no_marker` worktree (3 шт.) не чистятся никогда.

Предложение: падать явно, если корень не найден; классифицировать `gitdir_unresolvable` отдельно; убрать или ограничить prune (remove уже чистит свою запись); добавить отчёт `--report-unmarked`; в SKILL.md указать, что cleanup запускается только Windows-git.

### 5. Stale-запуски
- 2 запуска навсегда остались `status:"running"`, `active:true` без summary.json/run-manifest.json: nmon-pro-agent-1.2.0/security-remediation-20260905 (childPid 119968, последнее событие 2026-09-05), nMon_1.9_New-UI/security-435f7e35/batch-d-prime (childPid 15697, 2026-09-03).
- `--status-dir` определяет это корректно (`healthy:false, stale:true, reason:stale_heartbeat, pidAlive:false`), но ничего не переводит запись в терминальное состояние и нет команды обхода каталога запусков.

Предложение: `delegate.mjs --reconcile-runs <runs-root>` (или отметка `abandoned`) + документировать, что отсутствие summary.json = незавершённый запуск.

### 6. CRLF-шум в baseline и гейтах
- Baseline — сырой вывод `git status --porcelain` (delegate.mjs:268-276), сравнение строк (919, 1062, 1306, 1452), без `-c core.autocrlf=false`.
- В самом `Prime-agent-delegate` 4 файла показывают фантомную CRLF-модификацию: numstat 310/310, 1550/1550, 222/222, 975/975; `git diff --ignore-cr-at-eol --numstat` пусто; `.gitattributes` отсутствует.
- В прогоне с `--require-change` это даёт либо ложный `change_detected`, либо `unauthorized_change`, либо мгновенный отказ `--require-change requires a clean delegated worktree` (delegate.mjs:604-606).

Предложение: `-c core.autocrlf=false` и `--porcelain=v1 -z` в baseline/гейтах; `.gitattributes` (`* text=auto eol=lf`); регресс-тест.

## P3. Предпроверка, артефакты, тесты, документация

### 7. Нет предпроверки провайдера
`--check` (delegate.mjs:161-194) проверяет только `prime-agent --version` и `status --json` (локально: ok, 1 сервис). Ошибки 403/400 приходят после старта, и прогон сгорает. Предложение: `--probe-provider` (минимальный запрос) + классификация provider-ошибок (см. п.2b), чтобы такие отказы были видимы до запуска и не считались `protocol`.

### 8. Пробелы в тестах
Нет тестов на: protocol при `auto_retry`/`compaction`; сохранение diff при SIGINT/SIGTERM (тест test-delegate-integration.mjs:1057 не проверяет `worktreeDiff`); CRLF-baseline; WSL-резолв путей в cleanup. Добавить 4 регрессии — иначе п.1-4 не зафиксированы.

### 9. Мелкие консистентности
- `--prepare-command` жёстко зашивает `C:\Project-Prime\runs` (delegate.mjs:463), а cleanup читает `PRIME_DELEGATE_WORKTREES_ROOT` — сделать общий env-override.
- `summary.json` содержит `worktreeDiff`, но не `candidateDiff`/токены; `refineSourceAvailable` есть только в run-manifest.json.
- SKILL.md: раздел Cleanup (стр. 235-257) не предупреждает про запуск только Windows-git; раздел про interrupt (стр. 290-293) обещает «полный набор артефактов», но умалчивает, что diff не записывается.

## Рекомендуемый порядок работ
1. п.1 (потеря кандидата) — самое дорогое.
2. п.2 + п.6 (атрибуция и ложные изменения) — искажают вердикты.
3. п.3 (бюджет) — экономит время и токены.
4. п.4 (cleanup, риск потери worktree) — единственный потенциально разрушительный.
5. п.5, 7, 8, 9.
