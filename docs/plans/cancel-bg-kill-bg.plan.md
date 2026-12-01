# session/cancel должен убивать фоновые задачи агента HARNESS (volna-tweaks)

## Кратко для человека
- Что: твик плагина volna-tweaks «cancel убивает фоновые задачи»: по наблюдаемому сигналу `session/event` + `turn/end.reason.kind==='aborted'` (в т.ч. кнопка «Стоп», agent_unstick) плагин вызывает штатный fenced-реестр dsh `jobs.kill(jobId, sessionId, reason)` для всех незавершённых bash-задач сессии; саму эскалацию (SIGTERM группе → 3 с → SIGKILL) делает dsh, плагин сигналы не дублирует. Чужие сессии, задачи без владельца, задачи не-bash (pty-send/workflow) и сам dsh не трогаем. Терминальные сессии и сабагенты — вне scope этого этапа (отдельной задачей).
- Зачем: сейчас «Стоп» останавливает ход модели, но фоновые команды (долгие pytest, сборки, sleep-циклы) продолжают жить: CPU, диск, D-state на sshfs.
- Как: исследование недр dsh (канон `/home/goxa/dsh-tweaks` и пакет dsh 0.2.2-rc.1 — только чтение) → тест-репро бага (красный) → фикс в плагине без правки node_modules → зелёный прогон → README/PR-текст с шагами выката. Работа только в клоне `/home/goxa/project/infra/.wt/volna-tweaks-cancel-bg`, ветка `fix/cancel-kills-bg-20261201` от main `8928be9`; push не делаем.
- Цена/риск: ≈2 мест ≈ 45–65k токенов (оценка). Главный риск — зацепить чужое: защита — штатный реестр dsh с owner-fence по sessionId; перебираем только задачи с `owner === sessionId`; плагин не реализует собственные сигналы; D-state не блокирует ход; fail-open.
- От вас: ничего до конца; выкат в живой HARNESS (копия файлов нашего коммита в релиз dshagent и рестарт) — отдельным «да», шаги будут в PR-тексте.
- Не делаем: правку пакета dsh, push/PR/merge, рестарты служб, WSL (порт 2222 закрыт — только синтетические тесты), установку чего-либо, терминалы/сабагенты, правки index.js/cordis.patch.yml.

## Полосы
ID / что / зона записи / AC (артефакт/проверка/ожидаемо) / deps / tier / модель / роль

| ID | Что | Зона | AC | deps | tier | модель | роль |
|---|---|---|---|---|---|---|---|
| П0 | Клон канона, ветка, план-файл SSOT + журнал | клон целиком (создание), `docs/plans/cancel-bg-kill-bg.plan.md` | `git -C <клон> rev-parse HEAD` → `8928be9…`; `git branch --show-current` → `fix/cancel-kills-bg-20261201`; `git status --porcelain` пуст (кроме план-файла до коммита); журнал: `cost_est=45–65k`, `spawn` | — | mechanical | v4-pro (Lead) | lead |
| П1 | Исследование: фоновые задачи dsh, привязка к sessionId/turn, что делает `session/cancel`, какие события/хуки видит плагин, где теряется связь «отмена хода → дочерние процессы»; решение A (только плагин) или B (минимальный diff dsh + плагин-фолбэк) с обоснованием | `docs/cancel-bg-research.md` | документ с путями файлов dsh и номерами строк. Обязательные evidence-пункты: (1) fenced-реестр `ctx.get('jobs')` + `jobs.kill(jobId, sessionId, reason)` — где объявлен/реализован, семантика owner-fence, что делает с запущенными задачами (эскалация SIGTERM→SIGKILL, graceMs); (2) точный контракт отмены: событие `session/event` c `turn/end.reason.kind==='aborted'` (файл:строка; значения cancelled нет); (3) как перечислить незавершённые задачи сессии: `jobs.list(sessionId)` + фильтр `owner===sessionId` (задачи без владельца не наши), незавершённые статусы `running|stopping`, терминальные `completed|killed|failed` (dsh-jobs:42); гонка new→running; (4) что делает `session/cancel` в session-controller и почему jobs не трогает (первопричина «файл:строка — механизм»); (5) классы задач: bash job (in-scope), terminal session, subagent (out-of-scope с обоснованием); (6) интерфейс для П2 зафиксирован: имя события, поля, метод реестра, имя константы. Без секретов. `ctx.get('jobs') !== undefined` — evidence на живом профиле web (dsh-jobs/dsh-jobs-local в базовом бандле). Приёмка verifier v4-pro/high | ← П0 | complex | inherited (Lead) | backend-lead |
| П2 | Тест-репро `test/check-cancel-bg.cjs` (образец — `check-agent-guards.cjs`): синтетическая «сессия» с фоновым `sleep 300` + дочерним процессом. Этап 2.1 — каркас: запуск процессов через `setsid` (своя pgid), tmp-каталог `mkdtemp` + `DSH_HOME=<tmp>`, stub `ctx={on,get}`, fake-реестр jobs (spy `kill(jobId, sessionId, reason)` + `list` с owner-полями), cleanup своих групп в `finally`; БЕЗ выбора имён событий. Этап 2.2 (после П1) — красный прогон до фикса + негативные кейсы | `test/check-cancel-bg.cjs`, evidence в `docs/cancel-bg-repro-before.txt` | до фикса `node test/check-cancel-bg.cjs` → exit ≠ 0, фейл «kill не вызван для задач сессии» (баг воспроизведён), вывод в evidence. Фейк-реестр реализует семантику dsh (SIGTERM группе → 3 с → SIGKILL; dsh-subprocess-local:522, :290–308, dsh-bash-local:28) — тест эквивалентности семантики dsh, а не сигналов плагина. Кейсы: (1) реестр получил `kill(jobId, sessionId, 'cancel-bg')` для каждой незавершённой задачи сессии, процессы задач мертвы ≤10 с (эскалация — семантика фейка); (2) kill не вызван для другой сессии И для задачи без владельца (`owner` undefined), их процессы живы; (3) повторная отмена без ошибок; повторный kill по `stopping`-задачам допустим (реестр отвечает requested, settle по факту смерти группы); (4) задача с `trap "" TERM` мертва ≤10 с через фейк-эскалацию (семантика dsh); (5) `process.pid`/pgid тестраннера живы; (6) гонка: задача исчезла между перечислением и kill → без исключения, `outcome=gone`; (7) задача, зарегистрированная до отмены (без turnId — правило «все незавершённые задачи сессии»), гасится; (8) журнал: поля sessionId/jobId/outcome, ни полной команды, ни argv; реальный `agent-guards.jsonl` не изменён (mtime/размер); (9) fail-open: `jobs.kill` бросает → ход продолжается, в журнале `outcome=error`; (10) обработчик не дольше 2000 мс: фейк-реестр на kill возвращает нерезолвящийся промис, обработчик обязан вернуться ≤2000 мс и записать `outcome=timeout`; (11) `deactivate()`/смена конфига снимает подписку на событие (disposer); (12) задача сессии с `kind=pty-send`/`workflow` не гасится (их процессы живы). Unit-уровень явно: сквозная проверка «кнопка Стоп на живом агенте» — постусловие выката (ready-gate `not_reached`). Имя события в тесте сверяется с константой плагина | П2.1 ← П0; П2.2 ← П1 | standard→complex | inherited (Lead) | qa-sr |
| П3 | Фикс плагина: обработчик отмены → `jobs.list(sessionId)` → фильтр `job.owner === sessionId && job.kind === 'bash' && !isTerminal(job.status)` (unowned и не-bash — pty-send/workflow — не гасим) → `jobs.kill(jobId, sessionId, 'cancel-bg')` для каждой; собственную эскалацию сигналов и поиск pid/pgid не реализовывать (их делает dsh). Журнал через существующий `logEvent`: правило `cancel-bg`, поля sessionId, jobId, outcome, длительность; командные строки — ≤120 и маскирование. Fail-open: ошибки `jobs`/kill не ломают ход; повторная отмена — noop. Таймаут: `await Promise.race([jobs.kill(...), timer(2000)])`; при таймауте — `outcome=timeout`, ход не ждём. Scope: bash-задачи сессии; терминалы/сабагенты — out-of-scope (в doc/PR). Подчинение существующему флагу `agentGuards` (без правки Schema); отдельного выключателя нет — отключение откатом файлов (README/PR). Правка только существующего `tweaks/agent-guards-host.js` (без index.js/cordis.patch.yml; новый модуль не заводим — без index.js он не подключится). node_modules не патчить; если нужен патч dsh — только diff-описание | `tweaks/agent-guards-host.js` | `node --check` чист; тест П2 зелёный; `test/check-agent-guards.cjs` зелёный; diff только в клоне; `deactivate()` снимает подписку; приёмка verifier v4-pro/high (не автор) | ← П1, П2.2, baseline (qa-sr, `docs/cancel-bg-baseline-before.txt` до первых правок `tweaks/`) | complex | inherited (Lead) | backend-lead |
| П4 | Полный прогон: явный список 18 тестов (18 существующих `test/*.cjs` минус стендовый `check-traffic-light.cjs` плюс новый `check-cancel-bg.cjs`): check-agent-guards, check-cancel-bg, check-client, check-composer-mode, check-download, check-file-download, check-goal-keepalive, check-host, check-light-panel, check-mobile-composer, check-mobile-overlays, check-mobile-sidebar, check-mobile-tabs, check-queue-edit, check-queue-editor, check-tweaks-switch, check-updater, check-whisper. Baseline снимается ДО первых правок `tweaks/` в `docs/cancel-bg-baseline-before.txt`; в baseline пометить `check-cancel-bg: red by design (репро)` — для него baseline-исключение не действует, П4 FAIL при красном `check-cancel-bg`; остальные — построчное сравнение, предсуществующий фейл не возвращается владельцу П3 (в `not_checked`). Недоступные локально (стенд/браузер) — `not_checked` со ссылкой; `check-traffic-light.cjs` — not_checked (стенд). FAIL → владельцу П3 → тот же прогон (лимит 3 → blocker) | только чтение кода/запуск тестов; `docs/cancel-bg-baseline-before.txt` (владелец qa-sr) | все запущенные тесты passed; baseline-сверка ok; отчёт-строка ≤200 | ← П3 | standard | inherited (Lead) | qa-sr |
| П5 | README (раздел) + PR-текст: что изменено, журнал, поведение; шаги выката для Игоря — только файлы нашего коммита (планируется один: `tweaks/agent-guards-host.js`); index.js/cordis.patch.yml не копировать (в ветке они расходятся с живым релизом: +73 строки updater и др. — невыкаченные фичи); бэкап `.bak-pre-cancel-bg-<дата>` в существующем каталоге релиза (новый каталог не создавать), копию и бэкап делает dshagent (или root + `chown dshagent:dshagent`), проверка `ls -l` — владелец/права dshagent; рестарт dshagent в тихое окно (проверить: нет running-ходов `session/state`, `systemctl is-active dsh-dev`=inactive); постусловия (3083 отвечает; тестовая отмена бота даёт строку `cancel-bg` в журнале; страница плагина открыта); откат = вернуть `.bak` → рестарт → проверка; dshdev — не обязательный шаг (нет доступа, инстанс inactive — только под root/Игорь при необходимости); после обновления HARNESS — md5sum изменённых файлов и повтор выката при расхождении. Коммит в ветку: qa-sr коммитит свои файлы сам, backend-lead — свои; дерево чистое; push нет | `README.md`, `docs/pr-cancel-bg.md`, коммиты ветки; `docs/cancel-bg-research.md` (backend), `test/check-cancel-bg.cjs`+evidence+baseline (qa) | `git status --porcelain` пуст; все изменения закоммичены в `fix/cancel-kills-bg-20261201`; HEAD — 40 hex; PR-текст по-русски с бэкапом/проверкой/откатом; список файлов и diff до/после | ← П4 | standard | inherited (Lead) | backend-lead |
| П6 | Итоговая приёмка: verifier-субагент (не автор, v4-pro/high) пытается опровергнуть «готово»; план→факт; строка ready-gate + список шагов выката; `not_reached` — пуст только после попытки опровержения | — | строка `ready-gate | sha=<40 hex> | tree=clean | tests=… | critic=… | not_reached=<что ждёт «да»>` | ← П5 | complex | v4-pro (legacy subagent) | lead+verifier |

## Команда
| # | Имя | Дисциплина | Уровень | Модель | Зона записи | AC | deps |
|---|---|---|---|---|---|---|---|
| 1 | backend-lead | backend | lead | inherited (Lead) | `docs/cancel-bg-research.md`, `docs/pr-cancel-bg.md`, `tweaks/agent-guards-host.js`, `README.md` | П1, П3, П5 | ← П0 |
| 2 | qa-sr | qa | sr | inherited (Lead) | `test/check-cancel-bg.cjs`, `docs/cancel-bg-repro-before.txt`, `docs/cancel-bg-baseline-before.txt` | П2, П4 | П2.1 ← П0; П2.2 ← П1; П4 ← П3 |

- Обоснование команды: 1 домен (node-плагин volna-tweaks), но tier complex (разбор недр dsh + безопасность отмены) и прод-риск (код живёт на хуках живого dshagent) + стык плагин↔dsh → порог «команда не нужна» не выполнен. 2 места ≤4. `backend-lead` — владелец домена senior/lead (стык систем → *-lead).
- Lead (я): П0, план-файл/журнал, ведение аудита, приёмки, финальный отчёт. Код не пишу.
- Панель аудита S2 — из развёрнутых: backend-lead и qa-sr (каждый аудирует неавторские рубрики), председатель — Lead; verifier приёмок — разовый legacy-субагент v4-pro/high (место не занимает).
- Оценка: ≈2 мест ≈ 45–65k токенов (оценка).

## Аудит плана
Ревизия: rev2 `sha256=0f476ba11a88acac01c2ed009a0ef9120786b88ffdd3a47ecb1a7c13586b3025` (первый аудит), rev3 `sha256=50c1c8963151419ff697ae4f469b2f4df94c482566c5f6c54c9dc8a6c8d5ea97` (правка majors), **rev9 — текущая ревизия, заморожена для финальной приёмки**. Хеш ревизии — `sha256` ТЕЛА плана без раздела `## Журнал` (журнал только дописывается и хеш не меняет); запись в журнал: `revision=rev9 sha256=<S>`; проверка: `sed '/^## Журнал/,$d' docs/plans/cancel-bg-kill-bg.plan.md | sha256sum`. Итог S2: 0 blocker, 13 majors, 7 min; diff-аудит rev3: Fbl1/Fbl2/Fbl10 → fail, N1–N6; diff-аудит rev4: N2-bl (фильтр owner), N3/N4 (min), Fbl2b; приёмка rev5: qa-sr pass, backend-lead — N7/N10 (maj) + N8/N9 (min); приёмка rev6: qa-sr pass; П1: K1/K2; приёмка П6 verifier: pass, V1 (maj) + V2–V7 (min) → закрыты в 267b8b4/9c8f5a0/8cb7fda.

| ID | sev | находка | решение (в rev6) |
|---|---|---|---|
| Fbl1 | maj | П4 без списка тестов/baseline; check-client выпал из охвата | fixed: список 18 (вкл. check-client и check-cancel-bg), traffic-light → not_checked, baseline до П3 (план:20) |
| Fbl2 | maj | SIGKILL-эскалация/D-state/fail-open не покрыты AC | fixed: фейк = семантика dsh, кейсы (1)(4); fail-open/таймаут — кейсы (9)(10) (план:18) |
| Fbl3 | maj | нет setsid → изоляция групп не доказана | fixed: setsid-группы + кейс (5) (план:18) |
| Fbl4 | maj | имя события не зафиксировано | fixed: П1 п.6 + константа в тесте (план:17, план:18) |
| Fbl5 | min | нет изоляции записи теста (DSH_HOME) | fixed: tmp + проверка реального журнала (план:18) |
| Fbl6 | maj | «копия» живого релиза притащит невыкаченное | fixed: только файлы коммита; index.js/cordis.patch.yml не копировать — в ветке +73 строки updater (план:21) |
| Fbl7 | maj | откат без рестарта не работает | fixed: откат = restore+restart+проверка (план:21) |
| Fbl8 | maj | dshdev недоступен/inactive — шаг невыполним | fixed: dshdev не обязателен; проверка inactive (план:21) |
| Fbl9 | min | критерии приёмки выката не заданы | fixed: 3 постусловия + md5sum-сверка (план:21) |
| Fbl10 | min | владелец/права копии не указаны | fixed: копия/бэкап от dshagent (или root+chown), `ls -l` uid/gid (план:21) |
| Fbl11 | min | риск перезаписи dsh-update.path | fixed: md5sum после обновления HARNESS (план:21) |
| Fbl12 | min | П2.1 до П1 — каркас может быть переписан | fixed: каркас без имён событий, 2.2 после П1 (план:18) |
| N1 | maj | baseline не защищена зависимостью П3 | fixed: П3 deps ← baseline (qa-sr), до первых правок tweaks/ (план:19) |
| N2(rev3) | maj | противоречие spy-реестра и kill-теста | fixed: фейк реализует семантику dsh (эквивалентность), плагин сигналы не шлёт (план:18) |
| N3(rev3) | maj | три разных хеша ревизии | fixed: rev5 заморожена; единый sha в журнале после приёмки (план:36) |
| N4(rev3) | min | новый модуль без index.js не подключится | fixed: правим существующий agent-guards-host.js (план:19) |
| N5(rev3) | min | нет AC на disposer | fixed: кейс (11) + AC П3 (план:18, план:19) |
| N6(rev3) | min | кейс pid reuse потерял объект | fixed: гонка «job исчез» → outcome=gone (план:18) |
| N2(rev4) bl | bl | `list()` отдаёт и задачи без владельца; fence пропускает unowned на kill | fixed: фильтр `owner===sessionId && !isTerminal(status)` (план:17 п.3, план:19); кейс (2) расширен (план:18) |
| N3(rev4) | min | нет выключателя (флаг убран вместе с index.js) | fixed: подчинение `agentGuards`; отключение — откат файлов (план:19, план:21) |
| N4(rev4) | min | кейс (7) не отличает «предыдущий ход» | fixed: без turnId — «задача, зарегистрированная до отмены» (план:18) |
| Fbl2b(rev4) | min | fail-open/таймаут без тест-кейсов | fixed: кейсы (9)(10) (план:18) |
| Fqa1 | maj | механизм килла дублирует готовый шов dsh jobs.kill | fixed: П3 на jobs.kill, эскалация dsh (план:19) |
| Fqa2 | maj | «cancelled» не существует: `turn/end.reason.kind==='aborted'` | fixed: контракт в П1/П3 (план:17, план:19) |
| Fqa3 | maj | scope «фоновые задачи» не определён (jobs≠terminal≠subagent) | fixed: in-scope bash-задачи, terminal/subagent out-of-scope (план:4, план:17, план:19) |
| Fqa4 | maj | задача предыдущего хода не учтена | decision: гасим все незавершённые задачи сессии (задание Игоря: «задачи именно этой сессии»); тест-кейс (7) (план:18) |
| Fqa5 | maj | нет сквозного доказательства | fixed: unit-уровень явно; сквозное — постусловие выката, ready-gate not_reached (план:18, план:22) |
| Fqa6 | maj | нет негативных сценариев килла | fixed: кейсы (4)(5)(6)(8)(9)(10)(11) + идемпотентность (план:18) |
| Fqa7 | min | владелец коммита файлов qa не назначен | fixed: qa-sr коммитит свои файлы (план:21) |
| Fqa8 | min | AC журнала неоднозначен | fixed: поля sessionId/jobId/outcome; запрет полной команды/argv (план:18, план:19) |
| N7(rev5) | maj | правило проверки хеша ломается после добавления GO-маркера | fixed: хеш = тело плана без `## Журнал` (`sed '/^## Журнал/,$d' | sha256sum`); журнал не влияет (план:36) |
| N10(rev5) | maj | baseline может оправдать красный репро-тест | fixed: `check-cancel-bg: red by design (репро)`, baseline-исключение для него не действует, П4 FAIL при красном (план:20) |
| N8(rev5) | min | chronology журнала | fixed: строки журнала в порядке MSK (план:Журнал) |
| N9(rev5) | min | кейс (10) не проверяет таймаут | fixed: фейк kill — нерезолвящийся промис; обработчик ≤2000 мс, `outcome=timeout` (план:18) |
| M1(rev5) | min | статусы isTerminal не перечислены | fixed: незавершённые `running|stopping`, терминальные `completed|killed|failed` (план:17) |
| M2(rev5) | min | конфликт кейса (3) с фильтром stopping | fixed: повторный kill по `stopping` допустим, settle по смерти группы (план:18) |
| M3(rev5) | min | «4 постусловия» vs 3 в тексте | fixed: 3 постусловия + md5sum (план:21) |
| Mn1(rev6) | min | П3 без механизма таймаута | fixed: `Promise.race` 2000 мс, `outcome=timeout` (план:19) |
| Mn2(rev6) | min | нет строк M1–M3 в §Аудит | fixed: строки добавлены (настоящая правка) |
| K1(П1) | maj | фильтр без `job.kind` → погаснут pty-send/workflow той же сессии | fixed: `job.kind==='bash'` в П3 + кейс (12) (план:18, план:19) |
| K2(П1) | min | `session/cancel` плагину не доставляется; единственный сигнал — `turn/end(aborted)` | fixed: формулировка «наблюдаемый сигнал» (план:4) |
| V1(П6) | maj | кейс 6 (`outcome=gone`) не покрыт тестом | fixed: кейс 21 — vanishAfterList, unknown job → gone (267b8b4) |
| V2(П6) | min | кейс 3 слаб (нет счёта строк журнала) | fixed: ровно 1 строка на задачу при повторной отмене (267b8b4) |
| V3(П6) | min | нет кейса «`turn/end` с kind≠aborted не гасит» | fixed: кейс с kind='completed' (267b8b4) |
| V4(П6) | min | нет кейса `agentGuards=false` | fixed: кейс activate с флагом false (267b8b4) |
| V5(П6) | min | PR-док: права rw-rw-r-- vs 644 | fixed: 9c8f5a0 (644) |
| V6(П6) | min | таймаут: возможны 2 строки журнала на задачу | fixed: одна запись на задачу за диспатч (9c8f5a0) |
| V7(П6) | min | порядок MSK журнала | fixed: 8cb7fda |

Квитанции: backend-lead | rev2 0f476ba1… | zones=qa,devops | findings=12 | NO-GO; qa-sr | rev3 | zones=arch,backend-riski | findings=8 | NO-GO; оба diff-аудит rev3/rev4 — fail до закрытия maj → закрыты в rev5. Повторная приёмка rev5 — неавторами (backend-lead ↔ qa-sr). GO исполнения — после `gate | rev5 | blockers=0 | GO` в журнале.

## Симуляция (read-only, S2; Lead + панель)
- П2→П3: тест П2 использует fake-реестр jobs с реализацией семантики dsh (SIGTERM→SIGKILL) и owner-полями — «зелёный до фикса» невозможен; красный прогон фиксируется до П3.
- П1→П2.2: интерфейс (имя события, поля, метод) фиксируется в П1 п.6; без этого 2.2 не стартует.
- baseline: снимается qa-sr до первых правок `tweaks/`; П3 не начинает правку без baseline.
- П3→П4→П5: зелёный прогон qa → коммиты (qa свои, backend свои) → README/PR → приёмка.
- Негативные: отмена без задач (noop), повторная отмена (идемпотентность), jobs недоступен/бросает (fail-open, outcome=error), job исчез между перечислением и kill (outcome=gone), unowned-задача не гасится, задача из другого хода гасится (решение Fqa4).

## Ключевые допущения и риски
1. Основной путь — `jobs.kill` (штатный fenced-реестр dsh): плагин не реализует собственные сигналы и pid-поиск. Если research покажет, что реестр недоступен плагину — вариант B: минимальный diff dsh (описание в doc/PR) + плагин-фолбэк (регистрация pid через хуки запуска + kill по cancel). node_modules не патчить.
2. Чужие процессы: перебираем только `job.owner === sessionId && !isTerminal(status)`; задачи без владельца (хост/системные) не гасим; терминалы/сабагенты не трогаем (out-of-scope).
3. D-state (sshfs): плагин не ждёт завершения бесконечно — вызов kill без блокирующего ожидания, исход — в журнал; таймаут вызова (кейс 10).
4. Тесты синтетические (WSL недоступен): tmp-каталоги, setsid-группы, реальные процессы sleep; стендовый check-traffic-light — not_checked.
5. Сквозная проверка «кнопка Стоп на живом боте» — постусловие выката (после «да» Игоря), до выката — not_reached в ready-gate; эскалация сигналов — семантика dsh (фейк эквивалентен dsh-subprocess-local:290–308).
6. Push/PR не делаем: ветку забирает руководитель; merge — нельзя.
7. Диск: `df -h /` ≥10 GiB (сейчас 31G — ок).
8. Журнал: `/home/dshagent/.dsh/dsh-tweaks/agent-guards.jsonl` — существующий logEvent; поля sessionId/jobId/outcome; команды обрезаны/маскированы; в тестах — tmp DSH_HOME.
9. Выкат: только файлы коммита; index.js/cordis.patch.yml не копировать (в ветке невыкаченный updater); копия/бэкап от dshagent или root+chown; ls -l; md5sum после обновления HARNESS.
10. Отмена пустого/длинного хода гасит все незавершённые bash-задачи сессии — принятое продуктовое решение (задание Игоря), отражено в README/PR.
11. Плагин правится в существующем `tweaks/agent-guards-host.js` (без правки index.js): новый модуль не подключится без index.js, а index.js в ветке расходится с живым релизом.

## Журнал (ms = YYYY-MM-DD HH:MM MSK; 1 строка = 1 событие)
| ms | маркер | строка ≤120 |
|---|---|---|
| 2026-12-01 17:30 MSK | gate | GATE-1 approved; cost_est=45–65k |
| 2026-12-01 17:30 MSK | step | П0: клон .wt/volna-tweaks-cancel-bg; ветка fix/cancel-kills-bg-20261201 от 8928be9 |
| 2026-12-01 17:33 MSK | spawn | backend-lead (П1,П3,П5); qa-sr (П2,П4); inherited (Lead) |
| 2026-12-01 17:33 MSK | step | аудит S2: backend-lead — qa/devops, qa-sr — arch/backend |
| 2026-12-01 17:35 MSK | finding | rev2: backend-lead 12 (0bl/7maj/5min), qa-sr 8 (0bl/6maj/2min); 13 maj → rev3 |
| 2026-12-01 17:36 MSK | decision | kill scope = все незавершённые bash-задачи сессии (задание Игоря); кейс (7) |
| 2026-12-01 17:37 MSK | audit | rev3 50c1c89…: majors закрыты (батч); diff-аудит rev3 у неавторов |
| 2026-12-01 17:39 MSK | audit | rev4: закрытие N-ряда rev3; diff-аудит у неавторов |
| 2026-12-01 17:41 MSK | finding | rev3/rev4 diff: Fbl1/Fbl2/Fbl10 fail + N1–N6; N2 bl owner, N3/N4 min, Fbl2b → rev5 |
| 2026-12-01 17:42 MSK | audit | rev6 заморожена: revision=rev6 sha256=5c8393bf…; diff-аудит N7/N10 у qa-sr |
| 2026-12-01 17:43 MSK | finding | rev5 приёмка: qa-sr pass; backend-lead N7/N10 maj, N8/N9 min → rev6 |
| 2026-12-01 17:44 MSK | finding | rev6 дифф-аудит: qa-sr pass; N8/Mn1/Mn2 min → rev7 |
| 2026-12-01 17:44 MSK | step | qa П2.1+baseline: 15/17 passed, 2 предсуществующих; red-repro с 8928be9 |
| 2026-12-01 17:45 MSK | finding | П1: K1 maj (kind-фильтр), K2 min; baseline снят (38 строк) → rev8 |
| 2026-12-01 17:46 MSK | audit | rev7 заморожена: revision=rev7 sha256=73699054… (тело без журнала) |
| 2026-12-01 17:46 MSK | audit | rev8 заморожена: revision=rev8 sha256=e916da16… (тело без журнала) |
| 2026-12-01 17:47 MSK | gate | rev7 blockers=0 GO; старт П1 (backend-lead), П2.1+baseline (qa-sr) |
| 2026-12-01 17:47 MSK | gate | rev8 blockers=0 GO; П3 (backend-lead), П2.2 (qa-sr) |
| 2026-12-01 17:49 MSK | step | П3: tweaks/agent-guards-host.js +170/−2; 20/20 cancel-bg, 10/10 guards |
| 2026-12-01 17:50 MSK | step | П4 зелёный: 20/20 ×3, 10/10; not_checked: traffic-light, composer-mode, updater |
| 2026-12-01 17:51 MSK | step | П5: коммиты 604af3a (qa), 27a94a7 (план), d253d4d (фикс+docs); tree clean |
| 2026-12-01 17:54 MSK | spawn | verifier П6 (не автор): опровержение «готово» на d253d4d |
| 2026-12-01 17:56 MSK | finding | verifier: pass, V1 maj (gone), V2–V7 min → доработка |
| 2026-12-01 17:57 MSK | step | V6/V5: backend 9c8f5a0 (1 запись на задачу; права 644 в PR) |
| 2026-12-01 17:58 MSK | step | V1–V4: qa 267b8b4 (кейсы 21–24) |
| 2026-12-01 18:00 MSK | step | повторная приёмка verifier на 267b8b4 (V1–V7) |
| 2026-12-01 18:01 MSK | audit | rev9 заморожена: revision=rev9 sha256=9e2d1e31… (тело без журнала) |
| 2026-12-01 18:02 MSK | finding | verifier2: W1 maj (устаревший md5 в PR), W2–W4 min → закрытие |
| 2026-12-01 18:10 MSK | step | W1/W2/W4: backend f58a16e (md5 2bff8dfa; 24/24; потолок 200 в доках+код) |
| 2026-12-01 18:14 MSK | step | qa: кейс 25 (потолок 200) 6a4169d; 25/25, 10/10 |
| 2026-12-01 18:16 MSK | step | финальная приёмка verifier на 6a4169d |
| 2026-12-01 18:24 MSK | step | W2/min-cap/min-outcome: backend 0674924 (26/26, точный cap, README) |
| 2026-12-01 18:24 MSK | step | кейс 26 (ложный cap): qa 21a6e13; 26/26, 10/10 |
| 2026-12-01 18:26 MSK | step | финальная приёмка verifier на 21a6e13 |
| 2026-12-01 18:28 MSK | gate | П6 verifier: pass (0 bl/0 maj); 26/26, 10/10; 16/18 + 2 baseline |
| 2026-12-01 18:28 MSK | gate | итог: e85c99a; выкат в dshagent/рестарт — ждёт «да» Игоря (GATE-2) |
