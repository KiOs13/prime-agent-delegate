# Анализ делегированных сессий в C:\Project-Prime\runs за 12 и 13 сентября

Источник: `/mnt/c/Project-Prime/runs` (WSL). Время в отчёте: местное EEST (UTC+3), в артефактах — UTC (Z).
Метод: сначала `audit-summary.json` / `summary.json` / `run-manifest.json` / `health.json`, затем точечные выборки из `events.jsonl`, независимая проверка git-диффов и mtime в рабочей копии (согласно `reviewGuidance`).

## 1. Итог одной строкой

Всего за 12–13 сентября найдено **7 делегированных прогонов**. Пять прогонов 12 сентября завершились успешно и дошли до коммитов. Оба прогона 13 сентября **провалились**: первый был прерван внешним SIGTERM на 77-м ходу, второй упал по `protocol_incomplete`, не сделав ни одной правки. Работа при этом не потеряна: корневой агент/человек вручную довёл результат и закоммитил его как `163f6e11` + последующие коммиты.

## 2. Инвентаризация

| Проект / прогон | Режим | Рабочая копия | Начало (лок.) | Конец (лок.) | Ходов | Инстр. | Запись | Выход | Статус |
|---|---|---|---|---|---|---|---|---|---|
| nMon_1.9_New-UI/delegation-policy-run | implement | worktree `delegation-policy` | 09-12 23:20:23 | 09-12 23:22:17 | 11 | 10 | AGENTS.md | 0 | completed / normal_exit |
| nMon_1.9_New-UI/delegation-policy-verify-run | investigate | основная копия | 09-12 23:23:45 | 09-12 23:28:08 | 6 | 5 | 0 | 0 | completed / normal_exit |
| routing-v3/agent | implement | worktree nmon-pro-agent-1.2.0 | 09-12 23:36:55 | 09-12 23:39:51 | 9 | 8 | AGENTS.md | 0 | completed / normal_exit |
| routing-v3/server | implement | worktree nMon_1.9_New-UI | 09-12 23:37:19 | 09-12 23:39:59 | 7 | 6 | AGENTS.md | 0 | completed / normal_exit |
| routing-v3/verify | investigate | основная копия | 09-12 23:46:46 | 09-12 23:51:09 | 4 | 3 | 0 | 0 | completed / normal_exit |
| …/adaptive-fidelity/run | implement (autonomous) | worktree `adaptive-fidelity` | 09-13 15:26:35 | 09-13 15:44:43 | 77 | 74 | 30 | null | **failed / interrupted (SIGTERM)** |
| …/adaptive-fidelity/fix-run | prototype | тот же worktree | 09-13 15:46:14 | 09-13 15:50:51 | 9 (лимит 12) | 14 (все чтение) | 0 | 0 | **failed / protocol_incomplete** |

Общие параметры: `delegateVersion 2.0.0`, `primeVersion 0.9.4`, модель `omniroute/PrimeAgent`, единственный инструмент — `ipython`, `captureMode semantic-compact`, `timeoutMs 1 800 000`, `protocolComplete` у обоих провалов — `false`.

## 3. 12 сентября: пять успешных прогонов

**Пакет 1 — политика делегирования (nMon_1.9_New-UI).**
1. `delegation-policy-run` (implement, allowed `['AGENTS.md']`, requireChange true). За 113 с, 11 ходов, изменил `AGENTS.md` на 15+/7-. Контрольная сумма задания совпала (`taskSha256 62bb239c…efa09f62`). Итог закоммичен как **950a59fa** «Require delegation for all repository execution» (23:28).
2. `delegation-policy-verify-run` (investigate, read-only). За 263 с подтвердил: `M AGENTS.md`, `1 file changed, 15 insertions(+), 7 deletions(-)`, один хунк `@@ -32,13 +32,21 @@`, `diff --check` чистый, размер 12 389 Б < 20 480, утечек секретов нет, строк > 100 символов нет. Вердикт PASS, правок не делал.

**Пакет 2 — маршрутизация по сложности (routing-v3).**
3. `routing-v3/agent` (implement, репозиторий nmon-pro-agent-1.2.0). 9 ходов, заменил два абзаца §9 на блок `### Delegation` из 8 пунктов, 10+/3-. Совпал `taskSha256 815b76ac…dde01e`. Итог закоммичен как **5e8c9e3** (23:51).
4. `routing-v3/server` (implement, nMon_1.9_New-UI). 7 ходов, `AGENTS.md` 23+/14- (шесть пунктов в §1). Честно доложил, что часть контекста (раздел про Windows-агента) вне его рабочей копии. Итог закоммичен как **49ee4873** (23:51) и вытеснил более раннюю правку 950a59fa — в HEAD основной копии лежит именно версия `routing-v3/server`.
5. `routing-v3/verify` (investigate, read-only). 4 хода, 262 с, вердикт PASS по обоим репозиториям: `diff --check` rc 0, размеры 12 976 Б и 19 185 Б, изменения укладываются в один участок на репозиторий, текст вне участка байт-в-байт совпадает с HEAD.

Все пять — `exit 0`, `normal_exit`, `protocolComplete true`, ни одного упавшего вызова инструмента. Изменения не выходили за `allowedChanges`.

## 4. 13 сентября: два провалившихся прогона

### 4.1 `adaptive-fidelity/run` — прерван внешним SIGTERM

- Длительность ~1088 с (18 мин 8 с), 77 ходов, 74 вызова инструментов: 44 на чтение, 30 на запись, ни одной правки существующих файлов.
- `exitCode null`, `failureClass process`, `failureOwner environment`, `decisionReason interrupted_by_sigterm`, `worktreeDiff null`, `unauthorizedChanges []`.
- **Причина установлена точно — и это не таймаут, а осознанное решение оператора.** По журналу корневой сессии (`rollout-2026-09-11T00-43-41-…jsonl`, 12:44:42–12:44:43Z) корневой агент сам выполнил `wsl bash -lc 'kill -TERM 10112'` и написал: «Prime начал повторять уже пройденные проверки, поэтому останавливаю этот прогон и сохраняю его изменения. Следующий проход ограничу найденными дефектами, без повторного исследования».

Ранее в той же сессии корневой агент дважды зафиксировал замечания к кандидату (12:41:53Z: «исполнитель добавил второй индикатор статуса вместо уменьшения существующего. Это не принимаю»; 12:43:20Z: «Есть замечания к его варианту статуса и форме карточек»), а в 12:45:04Z сам сформулировал задание для короткого прохода («Do not commit. Work only inside supplied cwd. Existing candidate in this worktree needs exactly these [fixes]») — то есть `fix.md` родился из этой приёмки, а не из плана. Идле-таймаут (300 с) и общий (1800 с) не срабатывали: между последним событием и SIGTERM прошло ~29 с, суммарное время меньше общего лимита.
- Watchdog `runawayTurnsLimit` = 2 при `runawayTurnsObserved` = 0: счётчик не сработал, хотя прогон дошёл до 77 ходов. Защита от «холостых» ходов на этот случай не срабатывает, потому что она считает только ходы с `stopReason: length` без вызовов инструментов и без текста.
- Полезная работа сделана: 4 файла, 212 вставок / 24 удаления — `tests/test_servers_details_browser.js` (+78), `new-ui.css` (47+/16-), `responsive-tables.js` (85+/6-), `footer.php` (2+/2-). Все mtime попадают в окно прогона (лок. 15:32–15:40).
- Итогового отчёта нет (протокол оборван), коммита нет.

### 4.2 `adaptive-fidelity/fix-run` — `protocol_incomplete`, ноль правок

- Длительность ~277 с, 9 закрытых ходов из лимита 12, но 10 `turn_start` против 9 `turn_end` → `openTurnCount = 1`.
- 14 вызовов инструментов, **все только на чтение** (`grep`/`sed`), `changeDetectedAt null`, `writeToolCalls 0`.
- Последний ответ модели: «Checksum matched. Need two more targeted reads before editing.» — то есть прогон остановился на пороге правки.
- `exit 0`, но `status failed`, `lastReason protocol_incomplete`, `failureOwner prime_agent`. По `evaluateProtocol()` неполнота = одно из: не ровно один `session`, не 1 `agent_start`/`agent_end`, открытый ход, незакрытый вызов инструмента, дубли/сироты, битые строки. Здесь сработал открытый ход.
- **Ни одно требование `fix.md` не выполнено**: не убран `serverStatusDot`, не сделан индикатор 14px, не сведён статус только к «Online», карточки не получили радиус 2px, эвристика иконок не заменена явными аргументами, дата в `footer.php` не поправлена, тесты не обновлены, `node --check` не запускался.
- Из scratch-артефактов: `/tmp/servers-scratch/` (fixture.html, final.js, servers-fixture-cards.html) и копия тестового стенда в `%TEMP%\nmon-servers-cards`.

## 5. Что в итоге попало в основную копию

Кандидат из прерванного прогона **не был принят как есть**. Различия рабочей копии `adaptive-fidelity` против коммита `163f6e11`:

| Файл | В рабочей копии (прогон) | В коммите `163f6e11` |
|---|---|---|
| `tests/test_servers_details_browser.js` | ожидает текст `'OK'`, проверяет второй элемент `.nmon-status-dot` | ожидает `['Online']`, проверки точки нет |
| `new-ui.css` | комментарии про «status dot», сохранённый `border-radius:10px` | один комментарий «match the approved compact-card prototype», радиус 2px |
| `responsive-tables.js` | массив `serverMetricIcons` из 4 иконок | функция `serverMetricIcon(index)` с явным выбором по индексу |
| `footer.php` | `responsive-tables.js?v=20260914-server-cards` | `?v=20260913-server-cards` |

Хронология основной копии `C:\Project_Codex\nMon_1.9_New-UI` (ветка `codex/windows-update-operations`):
`a5eb5344` 15:20 «Record verified servers decoration production deployment» (HEAD рабочей копии на момент старта прогона) → **`163f6e11` 16:05 «Match Servers Adaptive card prototype»** (ручная доводка по смыслу `fix.md`) → `6b22f326` 16:31 → `f497e47a` 19:04 → `18060ef0` 19:17 → `5326cf7d` 19:57 «Align adaptive server metrics».

Текущее состояние основной копии: HEAD `5326cf7d`, `serverStatusDot` отсутствует, статус отображается как `Online` при `/^ok$/i`, правило 14px для `[title="OK"]` присутствует, явные иконки метрик и строк на месте, дата кэша `20260913-server-cards`. Часть работы после 19:17 ещё не закоммичена (тесты + CSS, продолжение темы CPU/core-метрик).

## 6. Аномалии и наблюдения

1. **Зацикливание не поймал watchdog.** 77 ходов и 30 записей при `runawayTurnsLimit=2` — счётчик равен нулю. Порог не покрывает случай «много ходов, много записей, повторные проверки».
2. **Обрыв протокола у обоих провалов.** У каждого есть `turn_start` без парного `turn_end`; в логе прогона №6 — 3 «сиротских» `tool_execution_end` (74 старта против 77 концов) и полностью нулевые `protocolEvidence` / `summary.protocol`, хотя событие `session` присутствует. Само по себе это уже делает `protocolComplete=false`.
3. **Правки вне окна прогона не детектируются.** Гейт `unauthorized_change` смотрит на дифф во время прогона; если файл правится после завершения, он этого не видит — поэтому mtime надо сверять с `startedAt/finishedAt` вручную (что и сделано).
4. **Ручная доводка вместо интеграции.** `fix-run` в режиме `prototype` вообще не имеет права на изменение без `requireChange`, но при этом его провал не был распознан как «нужна интеграция кандидата»: кандидат остался в рабочей копии невыбранным.
5. **Дрейф даты кэша.** Прогон поставил `20260914`, основная копия остановилась на `20260913` — рассинхрон версии статики между кандидатом и принятой версией.
6. **Провайдерская нестабильность в тот же день.** Два встроенных субагента, запущенных параллельно с этими прогонами (сессии `01a09ab9…` и `01a09aba…` в 15:24), завершились с `403 Forbidden` от `http://127.0.0.1:10100/v1/responses` — то есть часть работы в тот день вообще не дошла до исполнителя.

## 7. Рекомендации

1. Считать «холостым» не только `stopReason: length`, но и длинные серии повторных чтений: добавить watchdog по числу ходов без изменения файлов (например, >15 ходов подряд без записи → останов с сохранением кандидата).
2. Обрабатывать SIGTERM от оператора как штатный «сохранить и интегрировать кандидат»: сейчас прогон помечается `failed`, а `worktreeDiff` равен `null`, поэтому оставленный кандидат легко потерять.
3. Закрывать протокол принудительно при получении сигнала: дописывать синтетический `turn_end`/`agent_end`, чтобы `protocolComplete` отражал реальность, а не артефакт обрыва.
4. Перед принятием кандидата из прерванного прогона запускать короткую верификацию «кандидат vs требования» — именно это расхождение (`'OK'` против `'Online'`, лишний индикатор, радиус 10px, дата `20260914`) и было найдено вручную.
5. Для `prototype`-режима зафиксировать правило: если `writeToolCalls = 0` и `changeDetectedAt = null`, прогон должен завершаться с явным «изменений нет», а не только с `protocol_incomplete`.
6. Одинаковый `taskSha256` (`815b76ac…`, 1402 Б) у `routing-v3/agent` и `routing-v3/server` — это не дефект: задание общее и охватывает оба репозитория (текст начинается с «Edit only AGENTS.md in supplied cwd… New UI: … Windows Agent: …»). Просто учитывать это при разборе: по сумме задания нельзя различить две ветви работы.
7. Добавить в `reviewGuidance` проверку mtime внутри окна прогона как обязательный пункт (сейчас это делает человек вручную).


## 8. Состояние на момент разбора (2026-09-13, ~20:25 EEST) и что делать дальше

### 8.1 Что происходит сейчас

- **Активная сессия правит колонку ID** в `C:\Project_Codex\nMon_1.9_New-UI`: незакоммичено 2 файла, +10 строк. В `new-ui.css` — два правила `white-space: nowrap !important` для второй колонки; в `tests/test_servers_details_browser.js` — проверки видимости, `nowrap` и переноса заголовка/ячейки ID. `mtime` теста 20:23, активный журнал `rollout-2026-09-13T20-16-37-…`. Прежнее замечание про лишний `scratch/fixture-servers.html` уже неактуально — файла нет.
- **Кандидат из провалившегося прогона лежит в worktree** `C:/Project-Prime/worktrees/nMon_1.9_New-UI/adaptive-fidelity`: 4 файла, 232 вставки / 125 удалений, плюс локальная правка `SESSION.MD` (−16). Маркер `.prime-task-complete.json` = `failed`, run `7f6a85b2`. Патчи сохранены: `/home/user/adaptive-fidelity-candidate-4files.patch` (505 строк), полный — `/home/user/adaptive-fidelity-candidate.patch`.
- **Ни один делегированный прогон сейчас не идёт.** Свежайшие `summary.json` — 09-13 15:50. При этом два `health.json` висят в `running` с 09-03 и 09-05.
- **Регистрация worktree сломана:** `git worktree list` помечает все копии в `C:/Project-Prime/worktrees/*` как `prunable` («gitdir file points to non-existent location»). Работать с ними приходится через `--git-dir=<repo>/.git --work-tree=<path>`.

### 8.2 Дефект хранилища, который надо устранить первым

В `C:\Project_Codex\nMon_1.9_New-UI\.git\objects\pack\` — **32 файла `.idx` и только 3 файла `.pack`**. `git count-objects -v` пишет `no corresponding .pack` для 29 индексов, `git verify-pack` на таком индексе падает с `fatal: Cannot open existing pack file`, есть мусорный `pack-*.mtimes`. `git fsck` проходит (объекты достижимы из оставшихся пакетов), но чтение исторических объектов рвётся — это и есть «повреждённые Git-метаданные, `git diff 5326cf7` обрывается». Правка двух файлов тут не при чём, но любой разбор диффов будет спотыкаться.

### 8.3 План действий по приоритету

1. **Дождаться и проверить текущую правку колонки ID.** Только чтение: убедиться, что CSS-правила нужны, что тест падает на прежнем CSS (проверка не пустая) и что `node --check` проходит. Не коммитить.
2. **Решить судьбу кандидата `adaptive-fidelity`.** Либо выборочно принять недостающее, либо удалить worktree. Пока он не выбран и не удалён — мешает и путает.
3. **Починить пакеты Git** в основной копии: убрать 29 осиротевших `.idx` и мусорный `.mtimes`, затем `git multi-pack-index expire` / `git gc`. Сначала — резервная копия `.git` (активный пакет 219 МБ, операция не мгновенная).
4. **Закоммитить или откатить дрейф в `nmon-pro-agent-1.2.0`**: `.graphifyignore` и `implementation_plan.md` (+22/−1) с 09-12.
5. **Убрать мусорный дифф в `prime-agent-delegate`**: 3057 вставок / 3057 удалений в 4 файлах, но после `tr -d '\r'` содержимое совпадает байт-в-байт — это чистая разница LF/CRLF, а `.gitattributes` в репозитории нет. Лечится добавлением `.gitattributes` (`* text=auto eol=lf`) и повторным `add`.
6. **Прибрать осиротевшие `health.json`** (`nmon-pro-agent-1.2.0/security-remediation-20260905`, `nMon_1.9_New-UI/security-435f7e35/batch-d-prime`): они навсегда останутся `running`.
7. **Браузерные тесты запускать из Windows.** Из этого окружения `node tests/test_servers_details_browser.js` не работает: скрипт вызывает `spawnSync('wsl', …)`, а вложенный WSL падает с `UtilAcceptVsock: accept4 failed 110`; `npx playwright test` тестов не находит (файл — обычный node-скрипт, не playwright-spec), браузеры Playwright стоят только в Windows-кэше.

### 8.4 Правки в самом `prime-agent-delegate` по итогам разбора

- Считать «холостым» не только `stopReason: length`, но и серию повторных чтений без изменения файлов: 77 ходов прошли мимо `runawayTurnsLimit = 2`.
- При сигнале дописывать синтетический `turn_end`/`agent_end`, чтобы `protocolComplete` отражал реальность.
- При `interrupted` сохранять `worktreeDiff` и явно предлагать интеграцию кандидата: сейчас там `null`, и кандидат легко теряется.
- Для режима `prototype` разделить «изменений нет» (`writeToolCalls = 0`) и `protocol_incomplete`.
