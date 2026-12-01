# Исследование: `session/cancel` и фоновые задачи агента WSH (dsh 0.2.2-rc.1)

Полоса П1 плана `docs/plans/cancel-bg-kill-bg.plan.md`. Read-only разбор недр dsh: пакет
`/home/goxa/.nvm/versions/node/v22.23.3/lib/node_modules/@deepseek-ai/dsh` (версия 0.2.2-rc.1),
канон плагина `/home/goxa/dsh-tweaks`. Ниже пути указаны от корня пакета dsh:
`<dsh>/node_modules/@deepseek-ai/<пакет>/lib/…`. Все ссылки проверены скриптом (§10).

## 0. Итог

**Решение A (только плагин) достаточно; правка dsh не нужна.** Плагину доступен штатный
fenced-реестр фоновых задач `ctx.get('jobs')`; эскалацию сигналов (SIGTERM группе → 3 с →
SIGKILL) выполняет сам dsh внутри `job.cancel()` (реализация — `dsh-bash-local` +
`dsh-subprocess-local`). Плагин не ищет pid/pgid и не шлёт сигналов: он по событию отмены хода
перечисляет незавершённые bash-задачи сессии и вызывает `jobs.kill(jobId, sessionId, 'cancel-bg')`.
Вариант B (минимальный diff dsh + плагин-фолбэк) не нужен; описан в §9 как запасной.

Отмена хода в dsh устроена так: `session/cancel` (Remote) → `agent.cancel(...)` → abort сигнала
хода → `turn/end` с `reason.kind === 'aborted'`. Реестр `jobs` в этой цепочке не участвует:
задачи гасятся только при архивации/удалении сессии и при уничтожении агента (§5).

## 1. Evidence-пункт 1: реестр `ctx.jobs` (объявление, реализация, fence, эскалация)

### 1.1 Объявление сервиса

- `dsh-jobs/lib/index.js:68` — Service Definition: «The background-job Service Definition (`ctx.jobs`)».
- `dsh-jobs/lib/index.js:117-118` — конструктор `JobRegistry` объявляет имя сервиса: `super(ctx, "jobs")`
  (абстрактный шов; реализация — `dsh-jobs-local`).
- `dsh-jobs/lib/index.js:13-14` — назначение шва: «Answer `workspace/session-activity` … and
  `workspace/session-stop` by killing each of them».

### 1.2 Реализация (`dsh-jobs-local`)

- `:412` `start(spec)` — регистрация задачи; `:413` `resolveOwner(spec.owner)` — владельцем может быть
  только живой агент (`:537` `resolveOwner`, кидает «session … has no live agent»).
- `:503-504` `list(caller)` — **возвращает и задачи без владельца**:
  `job.owner === void 0 || job.owner.id === caller`.
- `:517-518` `kill(id, caller, reason)` → `killJob(expect(id, caller), reason)`.
- `:564-569` `expect(id, caller)` — fence: `unknown job …` и `assertAccess(job, caller)`;
  `:571-573` комментарий: «a job with an owner is reachable only by callers whose session id matches
  (an unowned job is open…)» — то есть **unowned-задачи пропускаются на kill любому вызывающему**.
- `:579-598` `view(job)` — публичная форма задачи: `id`, `kind`, `label`, `owner` (поле есть **только
  если владелец определён**, `:580`, `:586`), `status`, `startedAt`, `output`.
- `:348-350` `isTerminal(status)` — терминальные статусы: `completed | killed | failed`
  (нетерминальные: `running`, `stopping`).
- `:804-816` `ensureOwnerCleanup`/`disposeOwned` — задачи отменяются при уничтожении владельца-агента
  (`cancelForTeardown(owned, "owner disposed")`).

### 1.3 Эскалация сигналов (делает dsh, не плагин)

- `dsh-bash-local/lib/index.js:28` — `DEFAULT_GRACE_MS`: «Default SIGTERM→SIGKILL grace period
  (the `graceMs` config; matches OpenCode's 3s)»; `:61` — escalation описан как часть subprocess-пути.
- `dsh-subprocess-local/lib/index.js:522` — `signalChildGroup(child, signal)`:
  `process.kill(-child.pid, signal)` (сигнал **группе**), затем прямой pid; `:286-308` — ветки
  `SIGKILL`/`systemctl kill`.
- Прецеденты вызова из ядра:
  - `dsh-api-job-controller/lib/index.js:362-372` — `kill(request)` → `jobs.kill(request.jobId,
    request.sessionId, "cancelled by the user")` (кнопка kill в UI);
  - `dsh-tool-jobs/lib/index.js:520` — инструмент `job kill`: `jobs.kill(id, exec.agent?.id, args.reason)`;
  - `dsh-jobs/lib/index.js:32-38` — при `workspace/session-stop`: `registry.kill(job.id, sessionId,
    "session archived")` для запущенных задач сессии.

Вывод: плагину достаточно одного метода `jobs.kill(jobId, sessionId, reason)`; он неблокирующий —
возвращает `"requested"` (или `"already-finished"`), завершение задачи и сигналы идут в фоне.

## 2. Evidence-пункт 2: контракт отмены (`session/event` + `turn/end.reason.kind === 'aborted'`)

Цепочка от кнопки «Стоп» до события:

- `dsh-api-session-controller/lib/index.js:3626` — Remote-метод `cancel` (декоратор `:3459`);
  `:4083-4085` — проброс через `commands.cancel(request)`; `:960-966` — реализация:
  ```js
  cancel(request) {
    const agent = this.ctx.agents.get(request.sessionId);
    if (agent === void 0) throw new RemoteError("session/not-found", …);
    …
    agent.cancel({ kind: "user" }, { keepInbox: true });
    return { accepted: true };
  }
  ```
- `dsh-agent-loop/lib/index.js:579-586` — `Agent.cancel(cause, options)`: при `keepInbox` очередь не
  чистится, но `if (this.phase.kind !== "idle") this.phase.abort.abort(cause)` — прерывается
  **только сигнал текущей фазы**.
- `dsh-agent-loop/lib/index.js:488-500` — `abortedCancelCause(signal)` читает причину из сигнала.
- `dsh-agent-loop/lib/index.js:801-807` — в драйвере: `turnEnds = { kind: "aborted", reason: cause }`.
- `dsh-agent-loop/lib/index.js:819-827` — `this.session.append("turn/end", { turn, reason: turnEnds })`.

Типы (значения `cancelled` в dsh нет):

- `dsh-session/lib/types/types.d.ts:151-165` — `AgentCancelCause`: `user | parent | hook | disposed`;
  `:166-170` — `TurnEndCancelCause` (+`legacy` для импортов);
  `:171-181` — `TurnEndReasonMap.completed` и `aborted: { kind: 'aborted'; reason: TurnEndCancelCause }`;
  `:185-215` — `error | max-tokens | interrupted | forked`.
- Проверка отсутствия значения: `grep -n "cancelled" dsh-session/lib/types/types.d.ts` даёт три
  совпадения — все в комментариях (`:152` «Why an active agent driver was cancelled.», `:333`,
  `:349`), ни одного `kind: 'cancelled'` в `TurnEndReasonMap` (`:171-215`). Вне типов слово
  встречается только как код ошибки шлюза (`gateway/cancelled`), не как причина хода.

Доставка плагину:

- `dsh-session/lib/index.js:1524-1549` — `append(type, data)` строит событие
  `{ type, seq, time, data }` (deep freeze); для хода `data = { turn, reason }`.
- `dsh-session/lib/index.js:1585-1601` — `commit(event, entry)` рассылает `session/event`
  наблюдателям с аргументами `[session, event]`.
- Примеры подписки в самом dsh: `dsh-agent-loop/lib/index.js:318`, `dsh-acp/lib/index.js:1077`,
  `dsh-agent-instructions/lib/index.js:1473` — `ctx.on("session/event", (session, event) => …)`.
- `dsh-agent-loop/lib/index.js:791` — `agent/turn-stopping` **не** является сигналом отмены
  (диспатчится при любом завершении хода, когда очередь пуста).

Итоговый наблюдаемый контракт: `session/event`, `event.type === 'turn/end'`,
`event.data.reason.kind === 'aborted'`, `event.data.reason.reason.kind` ∈ `user | parent | hook |
disposed | legacy` (для кнопки «Стоп» — `user`). Отдельного события на запрос `session/cancel` в dsh
нет: `session/cancel` — имя Remote-запроса (`dsh-api-session-controller:3626`,
`dsh-experimental-liveshare:6485`), плагину оно не доставляется.

## 3. Evidence-пункт 3: перечисление незавершённых задач и гонки

- `dsh-jobs-local/lib/index.js:503` `jobs.list(sessionId)` → массив `view`-объектов (§1.2).
- Фильтр обязателен по двум причинам:
  1. `list()` включает задачи **без владельца** (`:504`, `:571-573`) — их гасить нельзя;
  2. поле `owner` в `view` есть только у задач с владельцем (`:580`, `:586`) — сравнивать с
     `sessionId` напрямую, `undefined` не должен совпадать.
- Статусы: нетерминальные `running | stopping` (образец правильного отбора —
  `dsh-jobs/lib/index.js:40-43` `runningJobs`: `job.owner === owner && (status === "running" ||
  status === "stopping")`); терминальные `completed | killed | failed` —
  `dsh-jobs-local/lib/index.js:348-350`.
- Гонка `new → running → settled`: регистрация задачи делает запись сразу в `store`
  (`dsh-jobs-local:412-476`, `store.set(id, job)`), а `killJob` для терминальной задачи возвращает
  `"already-finished"` и ничего не делает; если запись уже удалена, `expect` кидает `unknown job …`
  (`:565-566`). Плагин обязан ловить это и писать `outcome=gone`, не считая ошибкой хода.
- `start(spec)` требует, чтобы задачу обслуживал хотя бы один controller
  (`dsh-jobs-local:414-415` «no job controller serves this agent»); controller ставит
  `dsh-tool-jobs/lib/index.js:294` (`attachController("tool-jobs")`) — в живом профиле это загружено
  (§4.3).

## 4. Evidence-пункт 4: первопричина «отмена хода → дочерние процессы»

**Первопричина: `dsh-api-session-controller/lib/index.js:960-966` — механизм.**

1. `session/cancel` вызывается как Remote-метод (`:3626`, `:4083-4085`) и попадает в
   `SessionCommandController.cancel` (`:960-966`): берётся агент сессии и вызывается
   `agent.cancel({ kind: "user" }, { keepInbox: true })`.
2. `Agent.cancel` (`dsh-agent-loop/lib/index.js:579-586`) при `keepInbox: true` **не** уничтожает
   агента и не чистит очередь: он только `phase.abort.abort(cause)` — прерывает сигнал хода.
3. Прерывание превращается в запись `turn/end` с `reason.kind = "aborted"`
   (`dsh-agent-loop:488-500`, `:801-807`, `:819-827`).
4. Реестр `jobs` в файле контроллера не упоминается вовсе:
   `grep -n "jobs" dsh-api-session-controller/lib/index.js` → **ни одного совпадения**.
5. Задачи `jobs` отменяются dsh только в двух местах:
   - `dsh-jobs/lib/index.js:32-38` — `workspace/session-stop` (архивация/остановка сессии с работой);
   - `dsh-jobs-local/lib/index.js:804-816` — уничтожение владельца-агента (`disposeOwned`).
6. Отмена хода ни тем, ни другим не является: агент остаётся живым (`keepInbox: true`, фаза
   `idle` после хода), сессия не архивируется. Поэтому bash-задачи со статусом `running` и их
   дочерние процессы продолжают жить — ровно тот дефект, который закрывает план.

Следствие для плагина: точка встраивания — `session/event`/`turn/end(aborted)`; других сигналов не
требуется. «Стоп» в GUI, `agent_unstick` и любой другой отправитель `session/cancel` идут одним
путём (Remote-запрос → тот же `cancel`), поэтому одна подписка покрывает все входы.

## 5. Evidence-пункт 5: классы задач

| Класс | Где создаётся | Это `jobs`? | В scope |
|---|---|---|---|
| bash-команда агента (фоновая, `run_in_background`) | `dsh-tool-bash/lib/index.js:390-424`: `registry.start({ kind: "bash", … owner: exec.agent.id })` (`:395`, `:401`) | да, `kind === "bash"` | **да** |
| фоновая отправка в терминал | `dsh-tool-terminal/lib/index.js:397-410`: `jobs.start({ kind: "pty-send", owner: owner.id })` (`:404`, `:410`) | да, `kind === "pty-send"` | нет (план: терминалы out-of-scope) |
| фоновая задача workflow | `dsh-tool-workflow/lib/index.js:224-232`: `jobs.start({ kind: "workflow", owner: parent.id })` (`:225`, `:227`) | да, `kind === "workflow"` | нет (вне scope задачи) |
| терминальная сессия (pty) | `dsh-terminal` / `dsh-terminal-bash` (`ctx.terminals`) | нет | нет |
| сабагент | `dsh-tool-subagent` / `dsh-subagent*` (реестр агентов, не задач); `grep jobs` пуст | нет | нет |

**Важно для фикса:** фильтр только по `owner` погасит и `pty-send`, и `workflow` задачи той же
сессии — это нарушит объявленный scope (план:4, план:19). Поэтому в П3 нужен ещё один предикат
`job.kind === "bash"`. Обратное тоже верно: если продукты решат гасить и pty-send, это отдельное
решение, а не побочный эффект.

## 6. Evidence-пункт 6: интерфейс для П2 (контракт, фиксируется в тесте)

```js
// имена — константы модуля плагина, тест сверяет их с плагином (план:18)
const CANCEL_BG_EVENT = "session/event";      // событие сессии
const CANCEL_BG_TURN_END = "turn/end";        // тип записи о конце хода
const CANCEL_BG_REASON = "aborted";           // reason.kind отменённого хода
const CANCEL_BG_JOB_KIND = "bash";            // вид задачи в реестре jobs
const CANCEL_BG_RULE = "cancel-bg";           // поле rule журнала agent-guards.jsonl
const CANCEL_BG_KILL_REASON = "cancel-bg";    // третий аргумент jobs.kill
const CANCEL_BG_JOB_STATUSES = ["running", "stopping"]; // нетерминальные статусы

ctx.on(CANCEL_BG_EVENT, (session, event) => {
  if (event.type !== CANCEL_BG_TURN_END) return;
  if (event.data?.reason?.kind !== CANCEL_BG_REASON) return;
  const sessionId = session.id;
  const jobs = ctx.get("jobs");                         // ServiceDefinition ctx.jobs
  if (jobs === void 0) return;                          // fail-open
  for (const job of jobs.list(sessionId)) {
    if (job.owner !== sessionId) continue;              // unowned и чужие — не наши
    if (job.kind !== CANCEL_BG_JOB_KIND) continue;      // scope: только bash
    if (!CANCEL_BG_JOB_STATUSES.includes(job.status)) continue;
    try { jobs.kill(job.id, sessionId, CANCEL_BG_KILL_REASON); }
    catch { /* outcome=gone / error, ход продолжается */ }
  }
});
```

Поля события: `event.type`, `event.seq`, `event.time`, `event.data.{turn,reason}`,
`event.data.reason.{kind,reason.kind}`; `session.id` — идентификатор сессии, он же `owner` задач и
`caller` в `jobs.list/kill`. Тип записи журнала — JSON-строка `logEvent` (существующий механизм
`tweaks/agent-guards-host.js`), поля: `rule=cancel-bg`, `sessionId`, `jobId`, `outcome`
(`requested | already-finished | gone | error`), `durationMs`; команда/argv не пишутся.

## 7. Что плагин видит и чего не видит

- Видит: `session/event` (все записи лога сессии), `agent/turn-stopping` (не сигнал отмены),
  сервисы `ctx.get('jobs')`, `ctx.get('agents')`, `ctx.get('terminals')` (если загружены).
- Не видит: сам Remote-запрос `session/cancel` (это вызов API, не событие), pid/pgid чужих
  процессов (и не должен: сигналы шлёт dsh).
- Практический вывод: одна подписка `session/event` + проверка `turn/end && aborted` покрывает
  «Стоп» из GUI, `agent_unstick` и любой внешний `session/cancel`.

## 8. Проверка на живом профиле web (read-only)

- `/home/dshagent/.dsh/profiles/web/package.json`: в `dsh.profile.bundles` есть
  `@deepseek-ai/dsh-base`; `volna-tweaks` подключён как `link:/home/dshagent/.dsh/releases/volna-tweaks/1ceb567…`.
- `<dsh>/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml:96-97` — строка `id: jobs`,
  `name: '@deepseek-ai/dsh-jobs-local'`; `:289-290` — `id: tool-jobs`,
  `name: '@deepseek-ai/dsh-tool-jobs'`.
- `<dsh>/node_modules/@deepseek-ai/dsh-base/package.json:96` — зависимость
  `"@deepseek-ai/dsh-jobs-local": "0.2.2-rc.1"`; `package.json` пакета dsh — `"version": "0.2.2-rc.1"`.
- Следствие: сервис `jobs` (имя задано в `dsh-jobs/lib/index.js:117-118`) загружается базовым
  бандлом профиля web, поэтому `ctx.get('jobs') !== undefined` в хост-контексте плагина.
  Прямая интроспекция живого процесса read-only невозможна (нет API «прочитать ctx»), поэтому
  факт подтверждён по составу бандла; первая же строка журнала `cancel-bg` после выката подтвердит
  его в runtime. Реализация обязана оставаться fail-open: при `jobs === undefined` — тихий noop.

## 9. Решение и запасной вариант

- **A (принято):** плагин подписывается на `session/event` → `turn/end(aborted)` → `jobs.list` →
  фильтр (`owner`, `kind === 'bash'`, нетерминальный статус) → `jobs.kill(jobId, sessionId,
  'cancel-bg')`. Правка dsh не нужна: шов есть, fence есть, эскалация есть (§1.3).
- **B (не нужен; запасной):** если на живом профиле `ctx.get('jobs')` окажется недоступен —
  минимальный diff dsh: в `dsh-api-session-controller` после `agent.cancel(...)` вызвать
  `ctx.get('jobs')?.list(sessionId)` и `kill(...)` по тем же правилам (либо эмитить
  `session/cancel`-событие в `dsh-session`). Плагин-фолбэк тогда — регистрация pid/pgid через
  хуки запуска команд и kill по cancel; это хуже (свои сигналы, риск зацепить чужое), поэтому —
  только при недоступности штатного шва.

## 10. Как проверялись ссылки

Все ссылки вида `файл:строка` проверены скриптом: файл существует, строка ≤ числа строк файла,
цитируемый текст присутствует. Проверка выполнена на текущем пакете dsh 0.2.2-rc.1
(`/home/goxa/.nvm/versions/node/v22.23.3/lib/node_modules/@deepseek-ai/dsh`); для канона плагина
использован `/home/goxa/dsh-tweaks` (только чтение). Секретов в документе нет; `.env`/ключи не
читались.

## 11. Уточнения к плану (найдены в исследовании)

1. В плане (план:4) сказано «по `session/cancel` и при `turn/end` с `reason.kind === 'aborted'`».
   По факту это один путь: `session/cancel` — Remote-запрос, плагину как событие не доставляется;
   наблюдаемый контракт — `session/event`/`turn/end(aborted)` (§2). Формулировку в README/PR надо
   дать именно так, иначе появится соблазн подписаться на несуществующее событие.
2. В плане (план:19) фильтр указан как `owner === sessionId && !isTerminal(status)`. В реестре
   кроме bash-задач есть `pty-send` (фоновая отправка в терминал) и `workflow` — обе с тем же
   `owner`, поэтому без предиката `kind === 'bash'` они будут погашены, а это противоречит
   объявленному scope (план:4/19). Предложение: добавить `kind === 'bash'` в П3 и кейс в П2
   («pty-send/workflow задачи сессии не гасятся»).
