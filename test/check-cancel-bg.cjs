'use strict';
/**
 * Проверка твика «cancel убивает фоновые задачи сессии» (кнопка «Стоп» →
 * `session/cancel` → плагин зовёт штатный fenced-реестр dsh `jobs.kill`).
 *
 * Полоса П2 плана docs/plans/cancel-bg-kill-bg.plan.md.
 *
 * ЭТАП 2.1 (этот каркас): изоляция `$DSH_HOME` во временном каталоге, запуск
 * РЕАЛЬНЫХ процессов в собственных группах (каждый — лидер своей pgid), фейковый
 * реестр `jobs` с семантикой dsh (owner-fence, SIGTERM группе → graceMs →
 * SIGKILL), учёт запущенных групп и cleanup в `finally`. Имён событий отмены
 * здесь НЕТ: их фиксирует research П1 и передаёт backend-lead; кейсы уровня
 * плагина (1)(2)(3)(7)(9)(10)(11) добавляются на этапе 2.2 — там же имя события
 * сверяется с константой плагина.
 *
 * Семантика фейка повторяет код dsh 0.2.2-rc.1 (тест эквивалентности, а не
 * собственных сигналов плагина):
 *  - незавершённые статусы `running`/`stopping`, терминальные
 *    `completed`/`killed`/`failed` (dsh-jobs/lib/index.js:42);
 *  - `list(caller)` отдаёт и задачи без владельца, и задачи этого caller'а
 *    (dsh-jobs-local/lib/index.js:503-505), `view()` отдаёт `owner` строкой
 *    sessionId и опускает поле у задач без владельца (там же :579-599);
 *  - fence: задача с владельцем доступна только своему sessionId, задача без
 *    владельца открыта (там же :564-577) — поэтому плагин обязан сам
 *    фильтровать `owner === sessionId`;
 *  - `kill(id, caller, reason)` отдаёт 'requested' либо 'already-finished'
 *    (там же :517-519, :644-655);
 *  - сигналы: SIGTERM группе `process.kill(-pgid)`, затем SIGKILL после grace
 *    (dsh-subprocess-local/lib/index.js:522, :290-308; dsh-bash-local:28).
 *
 * Запуск: node test/check-cancel-bg.cjs
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

/** Незавершённые статусы задачи (dsh-jobs/lib/index.js:42). */
const RUNNING_STATUSES = Object.freeze(['running', 'stopping']);
/** Терминальные статусы задачи (dsh-jobs-local/lib/index.js:348-350). */
const TERMINAL_STATUSES = Object.freeze(['completed', 'killed', 'failed']);
/** Причина kill, которую плагин передаёт в реестр (план П3). */
const KILL_REASON = 'cancel-bg';

// Контракт интерфейса из research П1 (docs/cancel-bg-research.md, раздел 6).
// Тест сверяет эти имена с константами плагина — строкой в тесте они не живут.
const CANCEL_BG_EVENT = 'session/event';
const CANCEL_BG_TURN_END = 'turn/end';
const CANCEL_BG_REASON = 'aborted';
const CANCEL_BG_JOB_KIND = 'bash';
const CANCEL_BG_RULE = 'cancel-bg';
const CANCEL_BG_KILL_REASON = 'cancel-bg';
const CANCEL_BG_JOB_STATUSES = Object.freeze(['running', 'stopping']);

/** Предел вызова обработчика отмены (план:18, кейс 10). */
const HANDLER_LIMIT_MS = 2000;
/** Допуск на дрожание таймеров Node при проверке предела. */
const HANDLER_TOLERANCE_MS = 250;
/** Потолок числа задач, которые плагин гасит за один диспатч (план W4). */
const CANCEL_BG_MAX_JOBS = 200;
/** Пауза перед SIGKILL: dsh-bash-local graceMs по умолчанию = 3000 мс. */
const GRACE_MS = 3000;

/**
 * Семантика статуса: терминальный или нет.
 * @param {string} status - статус задачи.
 * @returns {boolean} true для completed|killed|failed.
 */
function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(status);
}

// --- процессы в собственных группах -----------------------------------------

/** Группы, запущенные тестом: pgid → описание. Чистятся в finally. */
const groups = new Map();

/**
 * Жива ли группа процессов.
 * @param {number} pgid - идентификатор группы.
 * @returns {boolean} true, если в группе есть хотя бы один процесс.
 */
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Жива ли отдельная группа процессов теста (или сам процесс).
 * @param {number} pgid - идентификатор группы.
 * @returns {boolean} true, если группа существует.
 */
function alive(pgid) {
  return groupAlive(pgid);
}

/**
 * Жив ли конкретный процесс.
 * @param {number} pid - идентификатор процесса.
 * @returns {boolean} true, если процесс существует.
 */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Группа процессов тестраннера (поле pgrp из /proc/self/stat). Нужна, чтобы
 * доказать: ни одна задача не запускается в группе тестраннера и её группа не
 * задетa киллом.
 * @returns {number} pgid тестраннера.
 */
function runnerPgid() {
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return Number(tail[2]);
}

/**
 * Запустить процесс лидером собственной группы (spawn с detached — это setsid(2)
 * в ребёнке, поэтому pgid ребёнка равен его pid).
 * @param {string} script - тело sh-скрипта.
 * @param {object} [extraEnv] - дополнительные переменные окружения группы.
 * @returns {{ pgid: number, child: import('node:child_process').ChildProcess }} описание группы.
 */
function startGroup(script, extraEnv = {}) {
  const child = spawn('/bin/sh', ['-c', script], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ...extraEnv },
  });
  child.unref();
  const pgid = child.pid;
  groups.set(pgid, script);
  return { pgid, child };
}

/**
 * Дождаться состояния «группа мертва».
 * @param {number} pgid - идентификатор группы.
 * @param {number} timeoutMs - предел ожидания.
 * @returns {Promise<boolean>} true, если группа умерла за отведённое время.
 */
async function waitGroupDead(pgid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!groupAlive(pgid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !groupAlive(pgid);
}

/**
 * Послать сигнал группе.
 * @param {number} pgid - идентификатор группы.
 * @param {NodeJS.Signals} signal - сигнал.
 * @returns {boolean} true, если сигнал отправлен.
 */
function signalGroup(pgid, signal) {
  try {
    return process.kill(-pgid, signal);
  } catch (_error) {
    return false;
  }
}

/** Погасить все группы, запущенные тестом (страховка в finally). */
async function cleanupGroups() {
  const pending = [...groups.keys()];
  groups.clear();
  for (const pgid of pending) {
    signalGroup(pgid, 'SIGKILL');
  }
  for (const pgid of pending) {
    await waitGroupDead(pgid, 2000);
  }
}

// --- фейковый реестр задач с семантикой dsh ---------------------------------

/**
 * Реестр задач-двойник dsh: те же поля `view()`, тот же fence по владельцу, та же
 * реакция на kill ('requested'/'already-finished') и та же эскалация сигналов.
 * Класс намеренно не повторяет плагин: сигналы шлёт только реестр.
 * @param {object} [options] - настройки.
 * @param {number} [options.graceMs] - пауза SIGTERM→SIGKILL.
 * @returns {object} реестр с методами list/kill/add/spy/settled.
 */
function createFakeJobs(options = {}) {
  const graceMs = options.graceMs ?? GRACE_MS;
  /** Задачи по id (владелец — sessionId строкой либо undefined). */
  const jobs = new Map();
  /** Задачи, которые исчезают сразу после первого list (кейс 6). */
  const vanishing = new Set();
  /** Принятые реестром вызовы kill: {id, caller, reason}. */
  const calls = [];
  /** Все попытки kill, включая отклонённые fence'ом и «исчезнувшую» задачу. */
  const attempts = [];
  /** Ожидание завершения конкретной задачи после kill. */
  const settledWaiters = new Map();
  /** Задача → промис завершения. */
  const settled = new Map();
  /** Режим «kill никогда не отвечает» для проверки таймаута (кейс 10). */
  let blocking = false;
  /** Режим «kill бросает» для проверки fail-open (кейс 9). */
  let failing = false;

  const view = (job) => ({
    id: job.id,
    kind: job.kind,
    label: job.label,
    ...(job.owner !== undefined ? { owner: job.owner } : {}),
    status: job.status,
    startedAt: 1,
  });

  const withAccess = (id, caller) => {
    const job = jobs.get(id);
    if (job === undefined) throw new Error(`unknown job ${id}`);
    if (job.owner !== undefined && job.owner !== caller) throw new Error(`job ${job.id} belongs to another session`);
    return job;
  };

  const settle = (job) => {
    const waiter = settledWaiters.get(job.id);
    if (waiter !== undefined) {
      settledWaiters.delete(job.id);
      waiter();
    }
  };

  return {
    /** Все вызовы kill по порядку (spy). */
    calls,
    /** Все попытки kill, включая отклонённые (spy до fence). */
    attempts,
    /**
     * Зарегистрировать задачу.
     * @param {object} spec - {id, owner?, status?, pgid?, label?}.
     * @returns {object} запись задачи.
     */
    add(spec) {
      const job = {
        id: spec.id,
        owner: spec.owner,
        kind: spec.kind ?? CANCEL_BG_JOB_KIND,
        status: spec.status ?? 'running',
        pgid: spec.pgid ?? null,
        label: spec.label ?? '',
      };
      jobs.set(job.id, job);
      settled.set(job.id, new Promise((resolve) => settledWaiters.set(job.id, resolve)));
      return job;
    },
    /** Убрать задачу (для кейса «исчезла между перечислением и kill»). */
    remove(id) {
      jobs.delete(id);
    },
    /**
     * Пометить задачу как исчезающую из реестра сразу после первого `list` —
     * гонка «была в списке, исчезла до kill» (план:18, кейс 6).
     * @param {string} id - id задачи.
     * @returns {void}
     */
    vanishAfterList(id) {
      assert.ok(jobs.has(id), `задача ${id} должна существовать`);
      vanishing.add(id);
    },
    /** Текущая запись задачи (для проверки в тесте). */
    get(id) {
      const job = jobs.get(id);
      assert.ok(job !== undefined, `задача ${id} должна существовать`);
      return job;
    },
    /**
     * Перечислить видимые caller'у задачи — как dsh: свои плюс без владельца.
     * @param {string} caller - sessionId.
     * @returns {object[]} проекции задач.
     */
    list(caller) {
      const visible = [...jobs.values()].filter((job) => job.owner === undefined || job.owner === caller).map(view);
      // Кейс 6: задача была в перечислении, но исчезла до kill — реестр ответит
      // «unknown job», как dsh-jobs-local:566.
      for (const id of [...vanishing]) {
        jobs.delete(id);
        vanishing.delete(id);
      }
      return visible;
    },
    /**
     * Остановить задачу: SIGTERM группе, затем SIGKILL после grace.
     * @param {string} id - id задачи.
     * @param {string} caller - sessionId вызывающего.
     * @param {string} reason - причина остановки.
     * @returns {Promise<'requested'|'already-finished'>|'requested'|'already-finished'} результат;
     *   в режиме blocking — нерезолвящийся промис.
     */
    kill(id, caller, reason) {
      attempts.push({ id, caller, reason });
      const job = withAccess(id, caller);
      calls.push({ id, caller, reason });
      if (failing) throw new Error('реестр недоступен (эмуляция сбоя)');
      if (blocking) return new Promise(() => {});
      if (isTerminalStatus(job.status)) return 'already-finished';
      job.status = 'stopping';
      const pgid = job.pgid;
      const finish = () => {
        job.status = 'killed';
        settle(job);
      };
      if (pgid === null) {
        // dsh завершает задачу асинхронно (settle ждёт производителя), поэтому и
        // здесь статус 'stopping' наблюдаем до следующего тика: повторный kill в
        // том же ходе получает 'requested', как в dsh-jobs-local:644-655.
        setTimeout(finish, 0);
        return 'requested';
      }
      signalGroup(pgid, 'SIGTERM');
      void (async () => {
        if (await waitGroupDead(pgid, graceMs)) {
          finish();
          return;
        }
        signalGroup(pgid, 'SIGKILL');
        await waitGroupDead(pgid, graceMs);
        finish();
      })();
      return 'requested';
    },
    /**
     * Дождаться перехода задачи в терминальный статус после kill.
     * @param {string} id - id задачи.
     * @param {number} timeoutMs - предел ожидания.
     * @returns {Promise<string>} итоговый статус.
     */
    async waitSettled(id, timeoutMs) {
      const job = jobs.get(id);
      assert.ok(job !== undefined, `задача ${id} должна существовать`);
      const promise = settled.get(id);
      await Promise.race([promise, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
      return job.status;
    },
    /** Включить/выключить режим «kill никогда не отвечает» (кейс 10). */
    setBlocking(value) {
      blocking = value === true;
    },
    /** Включить/выключить режим «kill бросает» (кейс 9). */
    setFailing(value) {
      failing = value === true;
    },
    /** Сколько задач в реестре. */
    get size() {
      return jobs.size;
    },
  };
}


// --- заглушка контекста плагина и журнал ------------------------------------

/** Модуль плагина: загружается в IIFE, помощникам нужен после загрузки. */
let plugin = null;

/**
 * Заглушка ctx хост-части плагина: `on` собирает подписки, `get` отдаёт сервис
 * `jobs`. Имя события в заглушке нейтрально — конкретика приходит из плагина.
 * @param {object} deps - зависимости.
 * @param {object} deps.jobs - фейковый реестр задач.
 * @returns {object} заглушка контекста с полем handlers.
 */
function createStubCtx({ jobs }) {
  /** Подписки по имени события. */
  const handlers = new Map();
  const ctx = {
    handlers,
    /**
     * Подписаться на событие (как это делает хост-часть плагина).
     * @param {string} name - имя события.
     * @param {Function} fn - обработчик.
     * @returns {Function} disposer.
     */
    on(name, fn) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {
        const current = handlers.get(name) ?? [];
        const index = current.indexOf(fn);
        if (index >= 0) current.splice(index, 1);
        if (current.length === 0) handlers.delete(name);
      };
    },
    /**
     * Отдать сервис по имени (плагин спрашивает `jobs`).
     * @param {string} name - имя сервиса.
     * @returns {object|undefined} сервис либо undefined.
     */
    get(name) {
      return name === 'jobs' ? jobs : undefined;
    },
    /**
     * Доставить событие подписчикам (как dsh: session, event).
     * @param {string} name - имя события.
     * @param {...unknown} args - аргументы обработчиков.
     * @returns {unknown[]} результаты обработчиков.
     */
    emit(name, ...args) {
      return [...(handlers.get(name) ?? [])].map((fn) => fn(...args));
    },
    /** Сколько подписок сейчас живо. */
    get subscriptionCount() {
      let total = 0;
      for (const list of handlers.values()) total += list.length;
      return total;
    },
  };
  return ctx;
}

/**
 * Записи журнала плагина из изолированного `$DSH_HOME`.
 * @returns {object[]} строки журнала (невалидные — как есть).
 */
function readJournal() {
  const file = path.join(process.env.DSH_HOME, 'dsh-tweaks', 'agent-guards.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch (_error) {
        return { raw: line };
      }
    });
}

/**
 * Записи журнала по правилу.
 * @param {string} rule - поле rule.
 * @returns {object[]} совпавшие строки.
 */
function journalByRule(rule) {
  return readJournal().filter((entry) => entry.rule === rule);
}

/**
 * Доставить событие отмены хода для сессии (тот же путь, что у dsh).
 * @param {object} ctx - заглушка контекста.
 * @param {string} sessionId - идентификатор сессии.
 * @returns {unknown[]} результаты обработчиков.
 */
function fireCancel(ctx, sessionId) {
  return ctx.emit(
    CANCEL_BG_EVENT,
    { id: sessionId },
    { type: CANCEL_BG_TURN_END, seq: 7, data: { turn: 3, reason: { kind: CANCEL_BG_REASON } } },
  );
}

/**
 * Доставить отмену и дождаться завершения асинхронных обработчиков плагина
 * (хост-часть может ждать `jobs.kill`), но не дольше предела кейса 10.
 * @param {object} ctx - заглушка контекста.
 * @param {string} sessionId - идентификатор сессии.
 * @returns {Promise<void>} завершение обработчиков либо предел ожидания.
 */
async function awaitCancel(ctx, sessionId) {
  const results = fireCancel(ctx, sessionId);
  const settled = Promise.all(results.map((result) => Promise.resolve(result))).catch(() => undefined);
  await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, HANDLER_LIMIT_MS + 500))]);
}

/**
 * Доставить конец хода с заданной причиной (для негативного кейса V3).
 * @param {object} ctx - заглушка контекста.
 * @param {string} sessionId - идентификатор сессии.
 * @param {string} kind - значение `reason.kind`.
 * @returns {unknown[]} результаты обработчиков.
 */
function fireTurnEnd(ctx, sessionId, kind) {
  return ctx.emit(CANCEL_BG_EVENT, { id: sessionId }, { type: CANCEL_BG_TURN_END, seq: 9, data: { turn: 4, reason: { kind } } });
}

/** Снять подписки плагина после кейса. */
function stopPlugin() {
  try {
    plugin.deactivate();
  } catch (_error) {
    // Плагин мог не активироваться — для кейса это не ошибка.
  }
}

// --- раннер -----------------------------------------------------------------

let passed = 0;
const failures = [];
/** CB_CONTINUE=1 — не останавливаться на первом фейле (для отчёта владельцу П3). */
const keepGoing = process.env.CB_CONTINUE === '1';
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok', name);
  } catch (error) {
    console.error('FAIL', name);
    console.error(error);
    failures.push({ name, error });
    if (!keepGoing) throw error;
    stopPlugin();
  }
}

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tweaks-cancel-bg-'));
  process.env.DSH_HOME = home;
  plugin = await import(pathToFileURL(path.join(__dirname, '..', 'tweaks', 'agent-guards-host.js')).href);

  /** Боевой журнал плагина: тест не должен его менять (план:18 кейс 8). */
  const liveLog = path.join('/home/dshagent/.dsh/dsh-tweaks/agent-guards.jsonl');
  const liveBefore = fs.existsSync(liveLog) ? fs.statSync(liveLog) : null;

  try {
    await test('каркас: $DSH_HOME изолирован во временном каталоге', () => {
      assert.ok(home.startsWith(os.tmpdir()), 'DSH_HOME должен быть в os.tmpdir()');
      assert.ok(!home.includes('/home/dshagent'), 'DSH_HOME не должен быть боевым');
      assert.equal(process.env.DSH_HOME, home);
      assert.ok(os.tmpdir().startsWith('/tmp') || os.tmpdir().startsWith('/var/'), 'tmpdir для теста');
    });

    await test('каркас: процесс запускается лидером своей группы', async () => {
      const { pgid } = startGroup('sleep 300');
      assert.ok(pgid > 1, 'pgid получен');
      assert.equal(alive(pgid), true, 'группа запущена');
      assert.notEqual(pgid, process.pid, 'задача не в группе тестраннера');
      const other = startGroup('sleep 300');
      assert.notEqual(other.pgid, pgid, 'у каждой задачи своя группа');
    });

    await test('реестр: list отдаёт свои и бесхозные, чужое скрыто', async () => {
      const jobs = createFakeJobs();
      jobs.add({ id: 's1-running', owner: 's1', pgid: startGroup('sleep 300').pgid });
      jobs.add({ id: 's1-stopping', owner: 's1', status: 'stopping' });
      jobs.add({ id: 's2-running', owner: 's2' });
      jobs.add({ id: 'unowned', owner: undefined });
      const mine = jobs.list('s1').map((job) => job.id).sort();
      assert.deepEqual(mine, ['s1-running', 's1-stopping', 'unowned'], 'list(s1) = свои + бесхозные');
      const theirs = jobs.list('s2').map((job) => job.id).sort();
      assert.deepEqual(theirs, ['s2-running', 'unowned'], 'list(s2) = свои + бесхозные');
      const unownedView = jobs.list('s1').find((job) => job.id === 'unowned');
      assert.equal('owner' in unownedView, false, 'у бесхозной задачи поля owner в проекции нет');
      const mineView = jobs.list('s1').find((job) => job.id === 's1-running');
      assert.equal(mineView.owner, 's1', 'owner в проекции — строка sessionId');
      // Именно поэтому плагин фильтрует owner === sessionId сам (план П3).
      assert.equal(mine.filter((id) => id === 'unowned').length, 1, 'бесхозная видна в list — фильтр обязателен');
      assert.ok(RUNNING_STATUSES.includes('stopping'), 'stopping — незавершённый статус');
      assert.equal(isTerminalStatus('stopping'), false);
      assert.equal(isTerminalStatus('killed'), true);
      assert.deepEqual([...RUNNING_STATUSES, ...TERMINAL_STATUSES], ['running', 'stopping', 'completed', 'killed', 'failed']);
    });

    await test('реестр: kill чужой задачи — отказ по fence', async () => {
      const jobs = createFakeJobs();
      jobs.add({ id: 's2-job', owner: 's2' });
      assert.throws(() => jobs.kill('s2-job', 's1', KILL_REASON), /belongs to another session/);
      assert.equal(jobs.calls.length, 0, 'отказ не считается вызовом kill');
      assert.throws(() => jobs.kill('нет-такой', 's1', KILL_REASON), /unknown job/);
    });

    await test('реестр: kill гасит всю группу — родителя и дочерний процесс', async () => {
      const jobs = createFakeJobs();
      const { pgid } = startGroup('sleep 300 & wait');
      jobs.add({ id: 'job-group', owner: 's1', pgid });
      assert.equal(alive(pgid), true, 'группа запущена');
      const result = jobs.kill('job-group', 's1', KILL_REASON);
      assert.equal(result, 'requested', 'kill принят');
      assert.deepEqual(jobs.calls, [{ id: 'job-group', caller: 's1', reason: KILL_REASON }], 'spy записал вызов');
      const status = await jobs.waitSettled('job-group', 10000);
      assert.equal(status, 'killed', 'задача перешла в killed');
      assert.equal(await waitGroupDead(pgid, 2000), true, 'в группе не осталось процессов');
    });

    await test('реестр: задача с trap "" TERM гибнет только через эскалацию SIGKILL', async () => {
      const jobs = createFakeJobs({ graceMs: GRACE_MS });
      // Маркер ждём до kill: иначе SIGTERM прилетит раньше, чем dash выполнит trap
      // (у дash default action на SIGTERM — смерть), и эскалация не проверится.
      const marker = path.join(home, 'trap-ready');
      const { pgid } = startGroup('trap "" TERM; : > "$CB_TRAP_READY"; while :; do sleep 1; done', {
        CB_TRAP_READY: marker,
      });
      const until = Date.now() + 3000;
      while (!fs.existsSync(marker) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(fs.existsSync(marker), true, 'trap установлен (маркер создан)');
      jobs.add({ id: 'job-stubborn', owner: 's1', pgid });
      assert.equal(alive(pgid), true, 'группа запущена');
      assert.equal(jobs.kill('job-stubborn', 's1', KILL_REASON), 'requested');
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(alive(pgid), true, 'SIGTERM проигнорирован — группа ещё жива');
      const status = await jobs.waitSettled('job-stubborn', 10000);
      assert.equal(status, 'killed', 'после grace задача остановлена');
      assert.equal(await waitGroupDead(pgid, 2000), true, 'группа погашена SIGKILL');
    });

    await test('реестр: уже завершённая задача — already-finished, идемпотентность', async () => {
      const jobs = createFakeJobs();
      jobs.add({ id: 'done', owner: 's1', status: 'completed' });
      assert.equal(jobs.kill('done', 's1', KILL_REASON), 'already-finished');
      jobs.add({ id: 'twice', owner: 's1' });
      assert.equal(jobs.kill('twice', 's1', KILL_REASON), 'requested');
      assert.equal(jobs.kill('twice', 's1', KILL_REASON), 'requested', 'повторный kill по stopping принят');
      assert.equal(jobs.calls.length, 3, 'каждый вызов виден в spy');
    });

    await test('каркас: тестраннер и его группа не задеты', async () => {
      assert.equal(processAlive(process.pid), true, 'тестраннер жив');
      const own = runnerPgid();
      assert.ok(Number.isInteger(own) && own > 1, 'pgid тестраннера прочитан из /proc/self/stat');
      assert.equal(groupAlive(own), true, 'группа тестраннера жива');
      for (const pgid of groups.keys()) {
        assert.notEqual(pgid, own, 'ни одна задача не запускается в группе тестраннера');
      }
      // Группа тестраннера может принадлежать обёртке (bash -c): важно лишь,
      // что она жива и не совпадает ни с одной группой задач теста.
      assert.notEqual(groups.size, 0, 'группы задач учтены');
    });

    await test('каркас: cleanup гасит все группы теста', async () => {
      const { pgid } = startGroup('sleep 300');
      assert.equal(alive(pgid), true, 'группа запущена перед cleanup');
      await cleanupGroups();
      assert.equal(alive(pgid), false, 'после cleanup группа мертва');
      assert.equal(groups.size, 0, 'учёт групп пуст');
    });

    await test('каркас: боевой журнал плагина не изменён', () => {
      assert.equal(fs.existsSync(path.join(home, 'dsh-tweaks', 'agent-guards.jsonl')), false, 'в изолированном DSH_HOME журнал не появился: плагин в 2.1 не активируется');
      const liveAfter = fs.existsSync(liveLog) ? fs.statSync(liveLog) : null;
      if (liveBefore === null) {
        assert.equal(liveAfter, null, 'боевой журнал не появился от прогона теста');
      } else {
        assert.equal(liveAfter.mtimeMs, liveBefore.mtimeMs, 'mtime боевого журнала не изменился');
        assert.equal(liveAfter.size, liveBefore.size, 'размер боевого журнала не изменился');
      }
    });

    // --- этап 2.2: уровень плагина (контракт П1, docs/cancel-bg-research.md §6)

    await test('плагин: kill вызван для каждой незавершённой bash-задачи сессии, процессы мертвы', async () => {
      const jobs = createFakeJobs();
      const running = startGroup('sleep 300');
      const stopping = startGroup('sleep 300 & wait');
      jobs.add({ id: 'job-running', owner: 's1', pgid: running.pgid });
      jobs.add({ id: 'job-stopping', owner: 's1', status: 'stopping', pgid: stopping.pgid });
      jobs.add({ id: 'job-done', owner: 's1', status: 'completed' });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        assert.deepEqual(
          jobs.calls.map((call) => call.id).sort(),
          ['job-running', 'job-stopping'],
          `kill не вызван для задач сессии (вызовы: ${JSON.stringify(jobs.calls)})`,
        );
        for (const call of jobs.calls) {
          assert.equal(call.caller, 's1', 'caller — sessionId сессии');
          assert.equal(call.reason, CANCEL_BG_KILL_REASON, 'причина kill — cancel-bg');
        }
        assert.equal(await waitGroupDead(running.pgid, 10000), true, 'процессы первой задачи мертвы ≤10 с');
        assert.equal(await waitGroupDead(stopping.pgid, 10000), true, 'процессы второй задачи (родитель+ребёнок) мертвы ≤10 с');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: чужая сессия и бесхозная задача не тронуты', async () => {
      const jobs = createFakeJobs();
      const foreign = startGroup('sleep 300');
      const unowned = startGroup('sleep 300');
      jobs.add({ id: 'job-foreign', owner: 's2', pgid: foreign.pgid });
      jobs.add({ id: 'job-unowned', owner: undefined, pgid: unowned.pgid });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        assert.deepEqual(jobs.calls, [], 'kill не вызван для чужой сессии и бесхозной задачи');
        assert.equal(alive(foreign.pgid), true, 'процессы чужой сессии живы');
        assert.equal(alive(unowned.pgid), true, 'процессы бесхозной задачи живы');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: задача не-bash вида (pty-send/workflow) не гасится', async () => {
      const jobs = createFakeJobs();
      const pty = startGroup('sleep 300');
      const flow = startGroup('sleep 300');
      jobs.add({ id: 'job-pty', owner: 's1', kind: 'pty-send', pgid: pty.pgid });
      jobs.add({ id: 'job-wf', owner: 's1', kind: 'workflow', pgid: flow.pgid });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        assert.deepEqual(jobs.calls, [], 'kill не вызван для pty-send/workflow (scope: только bash)');
        assert.equal(alive(pty.pgid), true, 'процессы pty-send живы');
        assert.equal(alive(flow.pgid), true, 'процессы workflow живы');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: задача, зарегистрированная до отмены, гасится (без turnId)', async () => {
      const jobs = createFakeJobs();
      const early = startGroup('sleep 300');
      jobs.add({ id: 'job-earlier-turn', owner: 's1', pgid: early.pgid });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        assert.deepEqual(jobs.calls.map((call) => call.id), ['job-earlier-turn'], 'задача прошлого хода погашена');
        assert.equal(await waitGroupDead(early.pgid, 10000), true, 'процессы задачи прошлого хода мертвы');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: повторная отмена без ошибок и без двойного счёта', async () => {
      const jobs = createFakeJobs();
      const group = startGroup('trap "" TERM; : > "$CB_READY"; while :; do sleep 1; done', {
        CB_READY: path.join(home, 'repeat-ready'),
      });
      const marker = path.join(home, 'repeat-ready');
      const until = Date.now() + 3000;
      while (!fs.existsSync(marker) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      jobs.add({ id: 'job-repeat', owner: 's1', pgid: group.pgid });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        await awaitCancel(ctx, 's1');
        assert.ok(jobs.calls.length >= 1, 'kill вызван');
        assert.ok(
          jobs.calls.every((call) => call.reason === CANCEL_BG_KILL_REASON && call.caller === 's1'),
          'все вызовы — с причиной и sessionId сессии',
        );
        assert.equal(await waitGroupDead(group.pgid, 10000), true, 'процессы погашены после повторов');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: задача исчезла между list и kill — outcome=gone, без исключения', async () => {
      const jobs = createFakeJobs();
      const group = startGroup('sleep 300');
      jobs.add({ id: 'job-vanished', owner: 's1', pgid: group.pgid });
      jobs.vanishAfterList('job-vanished');
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        assert.equal(jobs.attempts.length, 1, 'kill пытались вызвать один раз (задача была в list)');
        assert.equal(jobs.attempts[0].id, 'job-vanished', 'kill по исчезнувшей задаче');
        assert.equal(jobs.calls.length, 0, 'реестр отклонил kill: задача уже исчезла (unknown job)');
        const entries = journalByRule(CANCEL_BG_RULE).filter((entry) => entry.jobId === 'job-vanished');
        assert.equal(entries.length, 1, 'в журнале одна строка по задаче');
        assert.equal(entries[0].outcome, 'gone', 'outcome=gone (реестр ответил unknown job)');
        assert.equal(entries[0].sessionId, 's1', 'sessionId в строке');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: повторная отмена по погашенной задаче — ровно одна запись журнала', async () => {
      const jobs = createFakeJobs();
      const group = startGroup('sleep 300');
      jobs.add({ id: 'job-count', owner: 's1', pgid: group.pgid });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        assert.equal(await waitGroupDead(group.pgid, 10000), true, 'задача погашена первой отменой');
        await awaitCancel(ctx, 's1');
        const entries = journalByRule(CANCEL_BG_RULE).filter((entry) => entry.jobId === 'job-count');
        assert.equal(entries.length, 1, `записей по задаче после двух отмен: ${entries.length} (ожидалась 1)`);
        assert.equal(jobs.calls.length, 1, `вызовов kill по задаче: ${jobs.calls.length} (ожидался 1)`);
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: потолок 200 задач — гасит 200 по порядку list, остаток 50 жив, одна пометка cap', async () => {
      const jobs = createFakeJobs();
      const total = 250;
      const probe = startGroup('sleep 300');
      /** Задачи сверх потолка: реальные процессы, должны остаться живыми. */
      const survivors = [];
      for (let index = 1; index <= total; index += 1) {
        const id = `job-${String(index).padStart(3, '0')}`;
        if (index === 1) {
          jobs.add({ id, owner: 's1', pgid: probe.pgid });
        } else if (index > CANCEL_BG_MAX_JOBS) {
          const group = startGroup('sleep 300');
          survivors.push({ id, pgid: group.pgid });
          jobs.add({ id, owner: 's1', pgid: group.pgid });
        } else {
          jobs.add({ id, owner: 's1' });
        }
      }
      const marks = journalByRule(CANCEL_BG_RULE).length;
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        const expected = Array.from({ length: CANCEL_BG_MAX_JOBS }, (_, index) => `job-${String(index + 1).padStart(3, '0')}`);
        assert.equal(jobs.calls.length, CANCEL_BG_MAX_JOBS, `kill вызван ${jobs.calls.length} раз (потолок ${CANCEL_BG_MAX_JOBS})`);
        assert.deepEqual(jobs.calls.map((call) => call.id), expected, 'погашены первые 200 задач в порядке list');
        assert.equal(await waitGroupDead(probe.pgid, 10000), true, 'задача внутри потолка погашена');
        for (const survivor of survivors) {
          assert.equal(alive(survivor.pgid), true, `процессы ${survivor.id} живы (сверх потолка)`);
        }
        const added = journalByRule(CANCEL_BG_RULE).slice(marks);
        const caps = added.filter((entry) => entry.outcome === 'cap');
        assert.equal(caps.length, 1, `строк outcome=cap в журнале: ${caps.length} (ожидалась 1)`);
        assert.equal(caps[0].cap, CANCEL_BG_MAX_JOBS, 'в пометке cap=200');
        assert.equal(caps[0].sessionId, 's1', 'в пометке sessionId');
        const perJob = added.filter((entry) => typeof entry.jobId === 'string');
        assert.equal(perJob.length, CANCEL_BG_MAX_JOBS, `строк по задачам: ${perJob.length} (ожидалось ${CANCEL_BG_MAX_JOBS})`);
        const overCap = perJob.filter((entry) => !expected.includes(entry.jobId));
        assert.deepEqual(overCap, [], 'строк по задачам сверх потолка нет');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: ровно 200 своих задач не дают ложной пометки cap', async () => {
      const jobs = createFakeJobs();
      const probe = startGroup('sleep 300');
      for (let index = 1; index <= CANCEL_BG_MAX_JOBS; index += 1) {
        const id = `job-${String(index).padStart(3, '0')}`;
        jobs.add(index === 1 ? { id, owner: 's1', pgid: probe.pgid } : { id, owner: 's1' });
      }
      // В хвосте list — задача не наша, но ВИДИМАЯ в list (owner undefined):
      // dsh-jobs-local:503-505 отдаёт её любому caller'у, и старый код ставил
      // пометку cap на 201-й итерации, хотя отбрасывать было нечего.
      const foreignGroup = startGroup('sleep 300');
      jobs.add({ id: 'job-unowned-tail', owner: undefined, pgid: foreignGroup.pgid });
      // Задача другого владельца в list не попадает вовсе (fence dsh) — проверяем ниже.
      const ownedByS2 = startGroup('sleep 300');
      jobs.add({ id: 'job-foreign-owned', owner: 's2', pgid: ownedByS2.pgid });
      const marks = journalByRule(CANCEL_BG_RULE).length;
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        const expected = Array.from({ length: CANCEL_BG_MAX_JOBS }, (_, index) => `job-${String(index + 1).padStart(3, '0')}`);
        assert.equal(jobs.calls.length, CANCEL_BG_MAX_JOBS, `kill вызван ${jobs.calls.length} раз (ожидалось ${CANCEL_BG_MAX_JOBS})`);
        assert.deepEqual(jobs.calls.map((call) => call.id), expected, 'погашены ровно свои 200 задач в порядке list');
        assert.equal(await waitGroupDead(probe.pgid, 10000), true, 'задача сессии погашена');
        assert.equal(alive(foreignGroup.pgid), true, 'процессы задачи без владельца живы');
        assert.equal(alive(ownedByS2.pgid), true, 'процессы задачи другой сессии живы');
        assert.equal(
          jobs.list('s1').some((job) => job.id === 'job-foreign-owned'),
          false,
          'задача другой сессии в list(s1) не видна (fence dsh) — ложный cap ей не грозит',
        );
        const added = journalByRule(CANCEL_BG_RULE).slice(marks);
        const caps = added.filter((entry) => entry.outcome === 'cap');
        assert.equal(caps.length, 0, `строк outcome=cap: ${caps.length} — отбрасывания не было, пометка ложная`);
        assert.equal(
          added.filter((entry) => typeof entry.jobId === 'string').length,
          CANCEL_BG_MAX_JOBS,
          'строк по задачам ровно 200',
        );
        assert.equal(
          added.filter((entry) => entry.jobId === 'job-unowned-tail' || entry.jobId === 'job-foreign-owned').length,
          0,
          'строк по ненашим задачам нет',
        );
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: конец хода не по отмене (reason.kind !== aborted) не гасит задачи', async () => {
      const jobs = createFakeJobs();
      const group = startGroup('sleep 300');
      jobs.add({ id: 'job-normal-end', owner: 's1', pgid: group.pgid });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await Promise.all(fireTurnEnd(ctx, 's1', 'completed').map((result) => Promise.resolve(result))).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual(jobs.calls, [], 'kill не вызван при обычном завершении хода');
        assert.equal(alive(group.pgid), true, 'процессы задачи живы');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: при agentGuards=false отмена не гасит задачи и не пишет журнал', async () => {
      const jobs = createFakeJobs();
      const group = startGroup('sleep 300');
      jobs.add({ id: 'job-flag-off', owner: 's1', pgid: group.pgid });
      const ctx = createStubCtx({ jobs });
      // Журнал один на весь прогон: сравниваем с меткой до активации.
      const marks = journalByRule(CANCEL_BG_RULE).length;
      plugin.activate(ctx, { agentGuards: false });
      try {
        await awaitCancel(ctx, 's1');
        assert.deepEqual(jobs.calls, [], 'kill не вызван при выключенном флаге agentGuards');
        assert.equal(alive(group.pgid), true, 'процессы задачи живы');
        const added = journalByRule(CANCEL_BG_RULE).slice(marks);
        assert.deepEqual(added, [], 'при agentGuards=false новых строк cancel-bg нет');
        assert.equal(
          journalByRule(CANCEL_BG_RULE).filter((entry) => entry.jobId === 'job-flag-off').length,
          0,
          'по задаче выключенного твика записей нет',
        );
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: fail-open — kill бросает, журнал outcome=error', async () => {
      const jobs = createFakeJobs();
      jobs.add({ id: 'job-throws', owner: 's1' });
      jobs.setFailing(true);
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        const entries = journalByRule(CANCEL_BG_RULE).filter((entry) => entry.jobId === 'job-throws');
        assert.equal(entries.length, 1, 'в журнале одна строка по задаче');
        assert.equal(entries[0].outcome, 'error', 'outcome=error');
        assert.equal(entries[0].sessionId, 's1', 'в строке sessionId');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: kill без ответа — обработчик быстрый, журнал outcome=timeout', async () => {
      const jobs = createFakeJobs();
      const group = startGroup('sleep 300');
      jobs.add({ id: 'job-hang', owner: 's1', pgid: group.pgid });
      jobs.setBlocking(true);
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        const started = Date.now();
        await awaitCancel(ctx, 's1');
        const elapsed = Date.now() - started;
        assert.ok(
          elapsed <= HANDLER_LIMIT_MS + HANDLER_TOLERANCE_MS,
          `обработчик вернулся за ${elapsed} мс (предел ${HANDLER_LIMIT_MS} + допуск ${HANDLER_TOLERANCE_MS})`,
        );
        const entries = journalByRule(CANCEL_BG_RULE).filter((entry) => entry.jobId === 'job-hang');
        assert.equal(entries.length, 1, 'в журнале строка по зависшей задаче');
        assert.equal(entries[0].outcome, 'timeout', 'outcome=timeout');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: журнал без команд и argv, поля sessionId/jobId/outcome', async () => {
      const jobs = createFakeJobs();
      const group = startGroup('sleep 300');
      jobs.add({ id: 'job-log', owner: 's1', pgid: group.pgid, label: 'sleep 300 --секрет-в-команде' });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      try {
        await awaitCancel(ctx, 's1');
        await waitGroupDead(group.pgid, 10000);
        const entries = journalByRule(CANCEL_BG_RULE);
        assert.ok(entries.length >= 1, 'журнал получил строку cancel-bg');
        const entry = entries[entries.length - 1];
        assert.equal(entry.sessionId, 's1', 'sessionId в строке');
        assert.equal(entry.jobId, 'job-log', 'jobId в строке');
        assert.ok(['requested', 'already-finished', 'gone', 'error', 'timeout'].includes(entry.outcome), `outcome известный: ${entry.outcome}`);
        const raw = fs.readFileSync(path.join(home, 'dsh-tweaks', 'agent-guards.jsonl'), 'utf8');
        assert.ok(!raw.includes('секрет-в-команде'), 'текст команды в журнал не попал');
        assert.ok(!raw.includes('sleep 300'), 'командная строка в журнал не попала');
      } finally {
        stopPlugin();
      }
    });

    await test('плагин: deactivate снимает подписку', async () => {
      const jobs = createFakeJobs();
      jobs.add({ id: 'job-off', owner: 's1' });
      const ctx = createStubCtx({ jobs });
      plugin.activate(ctx, {});
      const before = ctx.subscriptionCount;
      assert.ok(before >= 1, 'подписка при активации есть');
      stopPlugin();
      assert.equal(ctx.subscriptionCount, 0, 'после deactivate подписок нет');
      fireCancel(ctx, 's1');
      assert.deepEqual(jobs.calls, [], 'после deactivate kill не вызывается');
    });

    await test('контракт: имена события и полей сверяются с константами плагина', () => {
      assert.equal(plugin.CANCEL_BG_EVENT, CANCEL_BG_EVENT, 'событие плагина = session/event');
      assert.equal(plugin.CANCEL_BG_TURN_END, CANCEL_BG_TURN_END, 'turn/end');
      assert.equal(plugin.CANCEL_BG_REASON, CANCEL_BG_REASON, 'aborted');
      assert.equal(plugin.CANCEL_BG_JOB_KIND, CANCEL_BG_JOB_KIND, 'bash');
      assert.equal(plugin.CANCEL_BG_RULE, CANCEL_BG_RULE, 'cancel-bg');
      assert.equal(plugin.CANCEL_BG_KILL_REASON, CANCEL_BG_KILL_REASON, 'cancel-bg');
      assert.deepEqual([...plugin.CANCEL_BG_JOB_STATUSES], [...CANCEL_BG_JOB_STATUSES], 'running|stopping');
    });

    if (failures.length > 0) {
      console.error(`cancel-bg: ${passed} passed, ${failures.length} failed`);
      process.exitCode = 1;
    } else {
      console.log(`cancel-bg: ${passed} passed`);
    }
  } finally {
    await cleanupGroups();
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
    } catch (_error) {
      // Временный каталог мог быть уже удалён — не мешает результату.
    }
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
