import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Хост-половина твика «страховка агентов» (agentGuards) бандла volna-tweaks.
 *
 * Механическая страховка к правилам агентов HARNESS (аудит промахов DeepSeek
 * 13.11.2026, план П0.1–П0.4): правило в пресете объясняет «почему», а хук
 * отказывает в вызове инструмента до исполнения. Каждый отказ называет номер
 * промаха из аудита и скилл с объяснением.
 *
 * Четыре проверки на `tools/pre-execute` (до тела инструмента):
 *  1. secrets — секрет в аргументах bash: `PGPASSWORD=<литерал>`, DSN
 *     (23.11.2026: и вывод `*.env`/`deploy.env` cat/sed/grep без маски — checkEnvDump),
 *     `postgres://user:<пароль>@`, `--password=<литерал>`, `Bearer <токен>`,
 *     известные префиксы токенов (ghp_, gho_, github_pat_, re_, sk-…, xox?-).
 *     Ссылка на переменную (`$VAR`, `${VAR}`, `$(…)`) разрешена.
 *  2. wip — выкат грязного дерева: команда с `+wip` рядом со словом выката;
 *     `dev-stand.sh deploy|resume` с `--allow-shared-tree`; `--worktree`
 *     или worktree лейна с незакоммиченными правками (`git status --porcelain`).
 *     `--ref <sha>` — чистый источник, пропускается.
 *  3. rootWrite — write/edit/apply_patch в основном checkout репозитория на
 *     ветке main/master внутри `agentGuardsRootWriteRoots`. Linked worktree
 *     (`.git` — файл) и пути из `agentGuardsRootWriteAllow` пропускаются.
 *  4. loop — N одинаковых вызовов подряд (имя + аргументы без description)
 *     у одного агента: N-й и следующие такие же получают отказ, другой вызов
 *     сбрасывает счётчик.
 *
 * Пятое правило — гашение фоновых задач при отмене хода (план
 * `docs/plans/cancel-bg-kill-bg.plan.md`): по `session/event` → `turn/end` с
 * `data.reason.kind === 'aborted'` (кнопка «Стоп», agent_unstick, внешний
 * `session/cancel`) плагин перечисляет задачи сессии в штатном fenced-реестре
 * dsh `ctx.get('jobs')`, отбирает `owner === sessionId && kind === 'bash' &&
 * status in (running, stopping)` и зовёт `jobs.kill(id, sessionId, 'cancel-bg')`.
 * Сигналы (SIGTERM группе → 3 с → SIGKILL) шлёт сам dsh; задач без владельца,
 * чужих сессий, `pty-send` и `workflow` не трогаем. Строка журнала: правило
 * `cancel-bg`, поля sessionId/jobId/outcome/durationMs, командные строки не
 * пишутся. Подчиняется флагу `agentGuards`; подписка снимается в `deactivate()`.
 * Проход ограничен 2000 мс: что не успело — `outcome=timeout`, ход не ждёт.
 *
 * Отказ пишется строкой JSON в `$DSH_HOME/dsh-tweaks/agent-guards.jsonl`
 * (ротация 1 МБ): время, правило, инструмент, сессия, № промаха. Значение
 * секрета в журнал не попадает — только вид совпадения.
 *
 * Отказоустойчивость: любая ошибка проверки = пропуск вызова (fail-open) и
 * строка `guard-error` в журнале; хук не должен останавливать работу агента
 * из-за собственного сбоя. git вызывается с таймаутом 3 с.
 *
 * Интерфейс модуля: `activate(ctx, config)`, `update(config)`, `deactivate()`;
 * для тестов — `checkSecrets`, `checkWipCommand`, `parseDevStand`,
 * `checkRootWrite`, `createLoopDetector`, `evaluate`.
 *
 * @module volna-tweaks/agent-guards-host
 */

/** Имя журнала отказов. */
const LOG_NAME = 'agent-guards.jsonl';
/** Порог ротации журнала. */
const LOG_MAX_BYTES = 1024 * 1024;
/** Таймаут git-проверок. */
const GIT_TIMEOUT_MS = 3000;

/** Событие сессии — единственный наблюдаемый сигнал отмены хода (dsh-session/lib/index.js:1585-1601). */
export const CANCEL_BG_EVENT = 'session/event';
/** Тип записи о конце хода в журнале сессии. */
export const CANCEL_BG_TURN_END = 'turn/end';
/** Причина конца хода при отмене: `cancelled` в dsh не существует (types.d.ts:171-181). */
export const CANCEL_BG_REASON = 'aborted';
/** Вид фоновой задачи, которую гасим при отмене (dsh-tool-bash/lib/index.js:395). */
export const CANCEL_BG_JOB_KIND = 'bash';
/** Причина kill, которую плагин передаёт в реестр dsh. */
export const CANCEL_BG_KILL_REASON = 'cancel-bg';
/** Правило журнала для строк отмены (поле `rule`). */
export const CANCEL_BG_RULE = 'cancel-bg';
/** Предел одного прохода по задачам: дальше `outcome=timeout`, ход не ждёт. */
export const CANCEL_BG_TIMEOUT_MS = 2000;
/** Запас бюджета: возврат обработчика должен уложиться в `CANCEL_BG_TIMEOUT_MS`. */
const CANCEL_BG_RETURN_MARGIN_MS = 250;
/** Сколько задач максимум перебираем за одну отмену (журнал не заливаем). */
const CANCEL_BG_MAX_JOBS = 200;
/** Незавершённые статусы задачи (dsh-jobs/lib/index.js:42). */
export const CANCEL_BG_JOB_STATUSES = Object.freeze(['running', 'stopping']);

/** Пути, запись в которые в основном checkout разрешена (относительно корня репо). */
export const DEFAULT_ROOT_WRITE_ALLOW = ['docs/plans/', '.cursor/plans/', 'reports/', '.local/', '.wt/', 'INFRA-CHANGES.md'];
/** Корни, внутри которых действует проверка записи в основной checkout. */
export const DEFAULT_ROOT_WRITE_ROOTS = ['/home/goxa/project'];

/** Ссылка на скилл и промахи для каждого правила. */
const RULE_INFO = {
  secrets: { skill: 'data-safety', misses: '18, 21' },
  wip: { skill: 'clean-worktree', misses: '1, 2, 8, 13' },
  rootWrite: { skill: 'clean-worktree', misses: '1, 2, 20, 26' },
  loop: { skill: 'ready-gate', misses: '16, 22' },
};

/** Значение — ссылка на переменную или подстановку, а не литерал. */
function isReference(value) {
  const v = String(value ?? '').replace(/^['"]/, '');
  return v.length === 0 || v.startsWith('$') || v.startsWith('`');
}

/**
 * Найти секрет-литерал в тексте команды.
 * @param {string} command - текст bash-команды.
 * @returns {string | null} вид совпадения либо null.
 */
export function checkSecrets(command) {
  if (typeof command !== 'string' || command.length === 0) return null;
  const pg = /\bPG(?:PASSWORD)=(\S*)/g;
  for (let m = pg.exec(command); m !== null; m = pg.exec(command)) {
    if (!isReference(m[1]) && m[1] !== "''" && m[1] !== '""') return 'PGPASSWORD=<литерал>';
  }
  const dsn = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^\s:@/'"]+:([^\s@/'"]+)@/gi;
  for (let m = dsn.exec(command); m !== null; m = dsn.exec(command)) {
    if (!isReference(m[1])) return 'DSN с паролем';
  }
  const pw = /--password[= ](\S+)/g;
  for (let m = pw.exec(command); m !== null; m = pw.exec(command)) {
    if (!isReference(m[1]) && !m[1].startsWith('-')) return '--password <литерал>';
  }
  const bearer = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/;
  const b = bearer.exec(command);
  if (b !== null && !isReference(b[1])) return 'Bearer <токен>';
  if (/\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}/.test(command)) return 'токен GitHub';
  if (/\bgithub_pat_[A-Za-z0-9_]{30,}/.test(command)) return 'токен GitHub';
  if (/\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{12,}/.test(command)) return 'ключ Resend';
  if (/\bsk-[A-Za-z0-9_-]{32,}/.test(command)) return 'API-ключ sk-…';
  if (/\bxox[abpr]-[A-Za-z0-9-]{20,}/.test(command)) return 'токен Slack';
  if (checkEnvDump(command)) return 'вывод .env-файла';
  return null;
}

/** Путь к env-файлу: `.env`, `.env.local`, `deploy.env`, `/etc/unico.env`. */
const ENV_FILE = /(?:^|[\s'"=<])(?:[^\s'"|;&<>]*\/)?(?:\.env(?:\.[\w-]+)?|[\w.-]+\.env)(?=$|[\s'"|;&)<>])/;
/** Команды, которые печатают содержимое файла. */
const PRINTERS = new Set(['cat', 'tac', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'nl', 'strings', 'xxd', 'od', 'hexdump',
  'sed', 'awk', 'gawk', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'cut', 'sort', 'uniq', 'column', 'diff', 'paste', 'tr', 'jq']);

/** Стадия конвейера сама маскирует или не печатает значения. */
function masksValues(stage) {
  const words = shellWords(stage);
  const tool = (words[0] ?? '').replace(/^.*\//, '');
  if (stage.includes('***')) return true;
  if (tool === 'wc') return true;
  if (tool === 'cut' && /-d\s*['"]?=['"]?/.test(stage) && /-f\s*1(?!\d|-)/.test(stage)) return true;
  if (['grep', 'egrep', 'fgrep', 'rg'].includes(tool) && words.some((w) => /^-[a-zA-Z]*[clLq][a-zA-Z]*$/.test(w) || ['--count', '--quiet', '--files-with-matches', '--files-without-match'].includes(w))) return true;
  return false;
}

/**
 * Разбить команду на конвейеры и стадии по `;`, `&&`, `||`, переводу строки и `|` вне кавычек.
 * @param {string} command - текст bash-команды.
 * @returns {string[][]} конвейеры, в каждом — стадии.
 */
function pipelines(command) {
  const out = [];
  let stages = [];
  let cur = '';
  let quote = null;
  const flush = (endChain) => {
    stages.push(cur); cur = '';
    if (endChain) { out.push(stages); stages = []; }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) { cur += ch + command[i + 1]; i += 1; continue; }
      if (ch === quote) quote = null;
      cur += ch; continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '\\' && i + 1 < command.length) { cur += ch + command[i + 1]; i += 1; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { flush(true); i += 1; continue; }
    if (ch === ';' || ch === '\n') { flush(true); continue; }
    if (ch === '|') { flush(false); continue; }
    cur += ch;
  }
  flush(true);
  return out;
}

/**
 * Вывод .env/deploy.env в лог (мера 1 разбора инцидентов 23.11.2026, «да» Игоря t1768s8250).
 * Отказ, если печатающая команда (cat/sed/grep/head…) читает env-файл, а ни она, ни следующие стадии
 * конвейера не маскируют значения. Разрешено: `set -a; . файл`, `grep -c|-q|-l`, `cut -d= -f1`, sed с маской `=***`, `| wc`.
 * @param {string} command - текст bash-команды.
 * @returns {boolean} отказать ли.
 */
export function checkEnvDump(command) {
  if (typeof command !== 'string' || !ENV_FILE.test(command)) return false;
  for (const stages of pipelines(command)) {
    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i].trim().replace(/^(?:sudo(?:\s+-\S+)*(?:\s+-u\s+\S+)?\s+|env\s+(?:\S+=\S*\s+)*|time\s+)+/, '');
      const tool = (shellWords(stage)[0] ?? '').replace(/^.*\//, '');
      if (!PRINTERS.has(tool) || !ENV_FILE.test(stage)) continue;
      if (stages.slice(i).some(masksValues)) continue;
      return true;
    }
  }
  return false;
}

/** Слова выката рядом с `+wip`. */
const DEPLOY_WORDS = /\b(?:dev-stand\.sh|deploy|rollout|promote|release|staging|docker\s+compose|systemctl\s+restart)\b/i;

/**
 * `+wip` в команде выката.
 * @param {string} command - текст bash-команды.
 * @returns {boolean} отказать ли.
 */
export function checkWipCommand(command) {
  if (typeof command !== 'string' || !command.includes('+wip')) return false;
  // Чтение журналов и поиск по ним разрешены: grep/rg/ag по строке «+wip».
  if (/^\s*(?:grep|rg|ag|git\s+log|git\s+grep)\b/.test(command)) return false;
  return DEPLOY_WORDS.test(command);
}

/** Аргументы строки shell без кавычек (достаточно для разбора флагов dev-stand). */
function shellWords(text) {
  const words = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) words.push(m[1] ?? m[2] ?? m[3]);
  return words;
}

/**
 * Найти вызовы `dev-stand.sh deploy|resume` в команде.
 * @param {string} command - текст bash-команды.
 * @returns {Array<{script: string, sub: string, lane?: string, worktree?: string, ref?: string, shared: boolean}>}
 */
export function parseDevStand(command) {
  if (typeof command !== 'string' || !command.includes('dev-stand.sh')) return [];
  const calls = [];
  for (const part of command.split(/&&|\|\||;|\n|\|/)) {
    const words = shellWords(part);
    const i = words.findIndex((w) => /(?:^|\/)dev-stand\.sh$/.test(w));
    if (i < 0) continue;
    const sub = words[i + 1];
    if (sub !== 'deploy' && sub !== 'resume') continue;
    const call = { script: words[i], sub, shared: false };
    for (let j = i + 2; j < words.length; j += 1) {
      const w = words[j];
      if (w === '--lane') call.lane = words[++j];
      else if (w === '--worktree') call.worktree = words[++j];
      else if (w === '--ref') call.ref = words[++j];
      else if (w === '--allow-shared-tree') call.shared = true;
      else if (w === '--dry-run') call.dry = true;
    }
    calls.push(call);
  }
  return calls;
}

/** Выполнить git с таймаутом; ошибка = null. */
function git(args, cwd) {
  return new Promise((done) => {
    execFile('git', ['-c', 'safe.directory=*', ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      done(error ? null : String(stdout));
    });
  });
}

/**
 * Проверить выкат dev-stand на грязное дерево.
 * @param {string} command - текст bash-команды.
 * @param {string | undefined} cwd - рабочий каталог вызова.
 * @param {(args: string[], cwd: string) => Promise<string | null>} [runGit] - для тестов.
 * @returns {Promise<string | null>} причина отказа либо null.
 */
export async function checkDevStand(command, cwd, runGit = git) {
  for (const call of parseDevStand(command)) {
    if (call.dry) continue;
    if (call.shared) return 'dev-stand --allow-shared-tree: общее дерево с чужими правками';
    if (call.ref) continue;
    const scriptPath = isAbsolute(call.script) ? call.script : cwd ? resolve(cwd, call.script) : null;
    let tree = call.worktree;
    if (tree && !isAbsolute(tree)) tree = cwd ? resolve(cwd, tree) : null;
    if (!tree && scriptPath && call.lane) tree = join(dirname(dirname(dirname(scriptPath))), '.local', 'worktrees', call.lane);
    if (!tree || !existsSync(tree)) continue;
    const status = await runGit(['status', '--porcelain'], tree);
    if (status === null) continue;
    if (status.trim().length > 0) {
      const n = status.trim().split('\n').length;
      return `в ${tree} ${n} незакоммиченных путей — стенд получил бы «+wip»`;
    }
  }
  return null;
}

/**
 * Найти ближайший `.git` вверх от пути.
 * @param {string} file - абсолютный путь файла.
 * @returns {{root: string, kind: 'dir' | 'file'} | null}
 */
export function findGitRoot(file) {
  let dir = dirname(file);
  for (let k = 0; k < 64; k += 1) {
    const dotgit = join(dir, '.git');
    try {
      const st = statSync(dotgit);
      return { root: dir, kind: st.isDirectory() ? 'dir' : 'file' };
    } catch (_error) {
      /* нет .git — выше */
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** Ветка основного checkout по .git/HEAD; detached — null. */
function headBranch(root) {
  try {
    const head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
    const m = /^ref: refs\/heads\/(.+)$/.exec(head);
    return m ? m[1] : null;
  } catch (_error) {
    return null;
  }
}

/**
 * Запись в основной checkout на main/master.
 * @param {string} file - путь файла (абсолютный).
 * @param {{roots?: string[], allow?: string[]}} [options]
 * @returns {string | null} причина отказа либо null.
 */
export function checkRootWrite(file, options = {}) {
  if (typeof file !== 'string' || !isAbsolute(file)) return null;
  const roots = options.roots ?? DEFAULT_ROOT_WRITE_ROOTS;
  const allow = options.allow ?? DEFAULT_ROOT_WRITE_ALLOW;
  const normalized = resolve(file);
  if (!roots.some((r) => normalized === r || normalized.startsWith(r.endsWith(sep) ? r : r + sep))) return null;
  const repo = findGitRoot(normalized);
  if (repo === null || repo.kind !== 'dir') return null;
  const branch = headBranch(repo.root);
  if (branch !== 'main' && branch !== 'master') return null;
  const rel = relative(repo.root, normalized).split(sep).join('/');
  if (allow.some((a) => (a.endsWith('/') ? rel.startsWith(a) : rel === a || rel.endsWith('/' + a)))) return null;
  return `${rel} — в основном checkout ${repo.root} на ветке ${branch}`;
}

/**
 * Детектор зацикливания: одинаковые вызовы подряд у одного агента.
 * @param {number} limit - на каком по счёту одинаковом вызове отказывать.
 */
export function createLoopDetector(limit = 3) {
  const last = new WeakMap();
  const fallback = new Map();
  return {
    limit,
    /**
     * @param {object | undefined} agent - агент вызова (ключ состояния).
     * @param {string} name - имя инструмента.
     * @param {unknown} args - аргументы.
     * @returns {number} сколько раз подряд повторён вызов (1 — первый).
     */
    hit(agent, name, args) {
      let key;
      try {
        const copy = args !== null && typeof args === 'object' ? { ...args } : args;
        if (copy && typeof copy === 'object') delete copy.description;
        key = `${name}\u0000${JSON.stringify(copy)}`;
      } catch (_error) {
        return 1;
      }
      const store = agent && typeof agent === 'object' ? last : fallback;
      const id = agent && typeof agent === 'object' ? agent : 'none';
      const prev = store.get(id);
      const count = prev && prev.key === key ? prev.count + 1 : 1;
      store.set(id, { key, count });
      return count;
    },
  };
}

/** Флаг включён: явный false выключает, отсутствие поля = дефолт true. */
function on(config, field) {
  return config?.[field] !== false;
}

/** Путь файла из аргументов write/edit/apply_patch. */
function targetPaths(name, args) {
  if (args === null || typeof args !== 'object') return [];
  if (name === 'write' || name === 'edit') return typeof args.file_path === 'string' ? [args.file_path] : [];
  if (name === 'apply_patch') {
    const text = typeof args.patch === 'string' ? args.patch : typeof args.input === 'string' ? args.input : '';
    const out = [];
    const re = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) out.push(m[1].trim());
    return out;
  }
  return [];
}

/**
 * Решение по вызову инструмента.
 * @param {{name: string, arguments?: unknown, agent?: object}} exec - вызов.
 * @param {object} config - развёрнутая конфигурация твика.
 * @param {{loop: ReturnType<typeof createLoopDetector>, cwdOf?: (agent: object) => string | undefined, runGit?: Function}} deps
 * @returns {Promise<{rule: string, reason: string} | null>}
 */
export async function evaluate(exec, config, deps) {
  const name = exec?.name;
  const args = exec?.arguments;
  if (typeof name !== 'string') return null;
  const cwdOf = deps.cwdOf ?? (() => undefined);
  if (on(config, 'agentGuardsLoop')) {
    const count = deps.loop.hit(exec.agent, name, args);
    const limit = Number(config?.agentGuardsLoopLimit) > 1 ? Number(config.agentGuardsLoopLimit) : deps.loop.limit;
    if (count >= limit) return { rule: 'loop', reason: `${count}-й одинаковый вызов «${name}» подряд` };
  }
  if (name === 'bash') {
    const command = typeof args?.command === 'string' ? args.command : '';
    if (on(config, 'agentGuardsSecrets')) {
      const kind = checkSecrets(command);
      if (kind) return { rule: 'secrets', reason: kind };
    }
    if (on(config, 'agentGuardsWip')) {
      if (checkWipCommand(command)) return { rule: 'wip', reason: 'команда выката с «+wip»' };
      let cwd = typeof args?.workdir === 'string' && args.workdir.length > 0 ? args.workdir : undefined;
      const base = exec.agent ? cwdOf(exec.agent) : undefined;
      if (cwd && !isAbsolute(cwd)) cwd = base ? resolve(base, cwd) : undefined;
      if (!cwd) cwd = base;
      const dirty = await checkDevStand(command, cwd, deps.runGit);
      if (dirty) return { rule: 'wip', reason: dirty };
    }
    return null;
  }
  if ((name === 'write' || name === 'edit' || name === 'apply_patch') && on(config, 'agentGuardsRootWrite')) {
    const base = exec.agent ? cwdOf(exec.agent) : undefined;
    for (const raw of targetPaths(name, args)) {
      const file = isAbsolute(raw) ? raw : base ? resolve(base, raw) : null;
      if (!file) continue;
      const why = checkRootWrite(file, {
        roots: Array.isArray(config?.agentGuardsRootWriteRoots) ? config.agentGuardsRootWriteRoots : undefined,
        allow: Array.isArray(config?.agentGuardsRootWriteAllow) ? config.agentGuardsRootWriteAllow : undefined,
      });
      if (why) return { rule: 'rootWrite', reason: why };
    }
  }
  return null;
}

/** Текст отказа агенту. */
export function denialText(hit) {
  const info = RULE_INFO[hit.rule] ?? { skill: 'ready-gate', misses: '—' };
  const advice = {
    secrets: 'Чтобы увидеть, какие ключи есть, используй env-keys <файл> (значения скрыты). Пароли, DSN и токены — только из env-файла (`set -a; . <файл>; set +a`), к БД — `psql service=<имя>` (~/.pg_service.conf). .env/deploy.env не выводить: только ключ с маской — `grep -c \'^KEY=\' <файл>` или `sed -n \'s/^\\(KEY\\)=.*/\\1=***/p\' <файл>`.',
    wip: 'Выкатывай только закоммиченный SHA: закоммить в своей ветке и `dev-stand.sh deploy --lane <лейн> --ref <sha>` или чистый worktree.',
    rootWrite: 'Корень репо и main/master — только чтение. Работай в своём worktree: `git worktree add .local/worktrees/<лейн> -b <ветка> origin/master` (или `dev-stand.sh worktree <лейн>`).',
    loop: 'Ты повторяешь один и тот же вызов. Смени подход: прочитай вывод, проверь гипотезу другой командой или опиши блокер руководителю.',
  }[hit.rule];
  return `volna-tweaks agent-guards [${hit.rule}]: ${hit.reason}. ${advice} Скилл: ${info.skill}. Промахи аудита 13.11: № ${info.misses}. Вызов не выполнен.`;
}

/** Строка-идентификатор для журнала: обрезана и без переводов строк. */
function shortId(value) {
  if (typeof value !== 'string') return undefined;
  return value.replace(/[\r\n\t]+/g, ' ').slice(0, 120);
}

/**
 * Событие отмены хода: `turn/end` с `data.reason.kind === 'aborted'`.
 * @param {{id?: string}} session - объект сессии из `session/event`.
 * @param {{type?: string, data?: object}} event - запись журнала сессии.
 * @returns {boolean} true, если ход отменён (кнопка «Стоп», agent_unstick, внешний cancel).
 */
export function isCancelEvent(session, event) {
  try {
    if (event?.type !== CANCEL_BG_TURN_END) return false;
    if (event?.data?.reason?.kind !== CANCEL_BG_REASON) return false;
    return typeof session?.id === 'string' && session.id.length > 0;
  } catch (_error) {
    return false;
  }
}

/**
 * Задачи сессии, которые гасим при отмене хода.
 *
 * Фильтр повторяет семантику dsh-jobs-local:503-599: `list()` отдаёт и задачи без
 * владельца, и свои; `owner` в проекции есть только у задач с владельцем. Поэтому
 * берём строго `owner === sessionId`, только bash-задачи (`pty-send`/`workflow`
 * вне scope — план П3) и только незавершённые статусы.
 * @param {object} jobs - реестр `ctx.get('jobs')`.
 * @param {string} sessionId - сессия, чьи задачи гасим.
 * @param {object} [info] - выходной признак усечения (`info.truncated = true`).
 * @returns {object[]} проекции задач для `jobs.kill`.
 */
export function collectCancelJobs(jobs, sessionId, info = {}) {
  let list;
  try {
    list = typeof jobs?.list === 'function' ? jobs.list(sessionId) : [];
  } catch (_error) {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const job of list) {
    try {
      const suitable = job?.owner === sessionId
        && job.kind === CANCEL_BG_JOB_KIND
        && CANCEL_BG_JOB_STATUSES.includes(job.status)
        && typeof job.id === 'string'
        && job.id.length > 0;
      if (!suitable) continue;
      // Потолок считаем по подходящим задачам: признак усечения ставим только
      // если после 200-й реально отброшена ещё одна наша bash-задача.
      if (out.length >= CANCEL_BG_MAX_JOBS) {
        info.truncated = true;
        break;
      }
      out.push(job);
    } catch (_error) {
      /* испорченная запись не мешает остальным */
    }
  }
  return out;
}

/** Каталог журнала; без DSH_HOME — null. */
function logDir() {
  const home = typeof process === 'object' ? process?.env?.DSH_HOME : undefined;
  return typeof home === 'string' && home.length > 0 ? join(home, 'dsh-tweaks') : null;
}

/** Строка JSON в журнал отказов (ошибки записи глотаются). */
export function logEvent(entry) {
  const dir = logDir();
  if (dir === null) return;
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, LOG_NAME);
    try {
      if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`);
    } catch (_error) {
      /* файла ещё нет */
    }
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
  } catch (_error) {
    /* журнал недоступен — отказ всё равно действует */
  }
}

/** Одно активное состояние. */
let runtime = null;

/**
 * Поставить хук `tools/pre-execute`.
 * @param {object} ctx - хост-контекст плагина.
 * @param {object} config - развёрнутая конфигурация.
 */
export function activate(ctx, config) {
  if (runtime !== null) deactivate();
  const state = { config: config ?? {}, loop: createLoopDetector(3), dispose: null, disposeCancel: null };
  const cwdOf = (agent) => {
    try {
      const wd = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined;
      const value = wd?.get?.(agent.session);
      return typeof value === 'string' ? value : undefined;
    } catch (_error) {
      return undefined;
    }
  };
  const handler = async (exec, next) => {
    let hit = null;
    try {
      if (state.config?.agentGuards !== false) hit = await evaluate(exec, state.config, { loop: state.loop, cwdOf });
    } catch (error) {
      logEvent({ rule: 'guard-error', tool: exec?.name, error: String(error?.message ?? error).slice(0, 200) });
      hit = null;
    }
    if (hit === null) return next();
    logEvent({
      rule: hit.rule,
      tool: exec?.name,
      session: exec?.agent?.session?.id,
      sub: exec?.parent !== undefined,
      reason: hit.rule === 'secrets' ? hit.reason : String(hit.reason).slice(0, 300),
      misses: RULE_INFO[hit.rule]?.misses,
    });
    return { kind: 'deny', reason: denialText(hit), info: { name: 'VolnaAgentGuard', code: `agent-guards/${hit.rule}` } };
  };
  /**
   * Отмена хода: погасить фоновые bash-задачи этой сессии через штатный реестр dsh.
   *
   * Плагин не ищет pid/pgid и не шлёт сигналов: `jobs.kill` в dsh сам делает
   * SIGTERM группе → graceMs → SIGKILL (dsh-bash-local:28, dsh-subprocess-local:522).
   * Любая ошибка — только строка в журнал (fail-open): ход не ломается.
   */
  const cancelHandler = async (session, event) => {
    try {
      if (state.config?.agentGuards === false) return;
      if (!isCancelEvent(session, event)) return;
      const jobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : undefined;
      if (jobs === undefined || jobs === null) return;
      const sessionId = session.id;
      const capInfo = {};
      const targets = collectCancelJobs(jobs, sessionId, capInfo);
      if (capInfo.truncated) {
        logEvent({ rule: CANCEL_BG_RULE, sessionId: shortId(sessionId), outcome: 'cap', cap: CANCEL_BG_MAX_JOBS });
      }
      if (targets.length === 0) return;
      /** Исход по каждой задаче: одна строка журнала на задачу за диспатч. */
      const results = new Map();
      let timer = null;
      // Каждую задачу гасим независимо: зависший kill одной не задерживает другие.
      const killAll = Promise.all(
        targets.map(async (job) => {
          const started = Date.now();
          try {
            const result = await Promise.resolve(jobs.kill(job.id, sessionId, CANCEL_BG_KILL_REASON));
            results.set(job.id, {
              outcome: result === 'already-finished' ? 'already-finished' : 'requested',
              durationMs: Date.now() - started,
            });
          } catch (error) {
            const message = String(error?.message ?? error);
            results.set(job.id, {
              outcome: message.startsWith('unknown job') ? 'gone' : 'error',
              durationMs: Date.now() - started,
              error: message.slice(0, 120),
            });
          }
        }),
      );
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), CANCEL_BG_TIMEOUT_MS - CANCEL_BG_RETURN_MARGIN_MS);
      });
      await Promise.race([killAll, timeout]);
      clearTimeout(timer);
      // Журнал пишем только здесь и один раз на задачу: продолжение killAll после
      // таймаута уже не пишет строк, поэтому поздний исход не даёт второй записи.
      for (const job of targets) {
        const done = results.get(job.id);
        logEvent({
          rule: CANCEL_BG_RULE,
          sessionId: shortId(sessionId),
          jobId: shortId(job.id),
          ...(done === undefined ? { outcome: 'timeout' } : done),
        });
      }
    } catch (error) {
      try {
        logEvent({
          rule: CANCEL_BG_RULE,
          sessionId: shortId(session?.id),
          outcome: 'error',
          error: String(error?.message ?? error).slice(0, 120),
        });
      } catch (_error) {
        /* журнал недоступен — ход всё равно продолжается */
      }
    }
  };
  const off = ctx.on('tools/pre-execute', handler, { prepend: true });
  state.dispose = typeof off === 'function' ? off : null;
  const offCancel = typeof ctx?.on === 'function' ? ctx.on(CANCEL_BG_EVENT, cancelHandler) : null;
  state.disposeCancel = typeof offCancel === 'function' ? offCancel : null;
  runtime = state;
  logEvent({ rule: 'start', pid: process.pid, config: summary(state.config) });
}

/** Сводка флагов для журнала. */
function summary(config) {
  return {
    secrets: on(config, 'agentGuardsSecrets'),
    wip: on(config, 'agentGuardsWip'),
    rootWrite: on(config, 'agentGuardsRootWrite'),
    loop: on(config, 'agentGuardsLoop'),
  };
}

/** Новые значения без перестановки хука. */
export function update(config) {
  if (runtime === null) return;
  runtime.config = config ?? {};
  logEvent({ rule: 'update', config: summary(runtime.config) });
}

/** Снять хук и подписку на отмену хода. */
export async function deactivate() {
  const state = runtime;
  runtime = null;
  if (state?.dispose) {
    try {
      state.dispose();
    } catch (_error) {
      /* уже снят */
    }
  }
  if (state?.disposeCancel) {
    try {
      state.disposeCancel();
    } catch (_error) {
      /* уже снят */
    }
  }
}
