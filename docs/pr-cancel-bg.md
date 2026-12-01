# Выкат: отмена хода гасит фоновые задачи агента (`cancel-bg`)

Пакет: `volna-tweaks`, хост-часть `tweaks/agent-guards-host.js`.
План и журнал: `docs/plans/cancel-bg-kill-bg.plan.md`. Исследование и первопричина:
`docs/cancel-bg-research.md`.

## Что меняется

- В существующем хосте страховки агентов появляется подписка на `session/event`:
  по `turn/end` с `data.reason.kind === 'aborted'` (кнопка «Стоп», `agent_unstick`,
  внешний `session/cancel`) плагин гасит **все незавершённые bash-задачи этой
  сессии** через штатный fenced-реестр dsh: `ctx.get('jobs').list(sessionId)` →
  фильтр `owner === sessionId && kind === 'bash' && status in (running, stopping)`
  → `jobs.kill(id, sessionId, 'cancel-bg')`.
- Сигналы (SIGTERM группе процессов → 3 с → SIGKILL) шлёт сам dsh; плагин pid/pgid
  не ищет и ничего не убивает вручную.
- Журнал — `$DSH_HOME/dsh-tweaks/agent-guards.jsonl`, строка `rule: cancel-bg`
  с полями `sessionId`, `jobId`, `outcome` (`requested | already-finished | gone |
  error | timeout`), `durationMs`; команд и argv в журнале нет.
- Поведение подчиняется общему флагу `agentGuards`; отдельного переключателя нет —
  отключение только откатом файла (шаги ниже).

**Не меняется:** `index.js`, `client.js`, `cordis.patch.yml` — новых флагов нет,
клиентская половина не правится. Копировать в релиз эти файлы **нельзя**: в ветке
`index.js`/`client.js` содержат невыкаченные изменения (автообновление и др.).

## Что копировать (один файл)

```
tweaks/agent-guards-host.js
```

## Шаги выката (выполняет человек с root; агент службу не перезапускает)

Живой релиз у `dshagent`:
`/home/dshagent/.dsh/releases/volna-tweaks/1ceb567c94664d42f067f67ac429860994a59c08`
(подключён через `link:` в `/home/dshagent/.dsh/profiles/web/package.json`;
каталог релиза принадлежит `dshagent:dshagent`, родитель `releases/volna-tweaks` —
`root:root`, поэтому новый каталог релиза не создаём).

1. **Бэкап** (от `dshagent`; если команды выполняет root — с `chown` обратно):

   ```
   cd /home/dshagent/.dsh/releases/volna-tweaks/1ceb567c94664d42f067f67ac429860994a59c08
   cp -a tweaks/agent-guards-host.js tweaks/agent-guards-host.js.bak-pre-cancel-bg-<дата>
   ls -l tweaks/agent-guards-host.js tweaks/agent-guards-host.js.bak-pre-cancel-bg-<дата>
   ```

   Ожидаемо: владелец/группа `dshagent:dshagent`, права `-rw-r--r--` (644) — как
   у живого файла сейчас; измениться должны только содержимое и mtime.

2. **Копия** нового файла из ветки `fix/cancel-kills-bg-20261201` в тот же каталог
   (`tweaks/agent-guards-host.js`), затем `ls -l` — владелец снова `dshagent:dshagent`
   (после копии root'ом: `chown dshagent:dshagent tweaks/agent-guards-host.js`).

3. **Тихое окно** перед рестартом:

   - на странице `http://127.0.0.1:3083` нет активных ходов (у сессий не видно кнопки
     «Стоп»/индикатора выполнения, нет работающих субагентов);
   - `systemctl is-active dsh-dev` → `inactive` (инстанс `dsh-dev` не запускается
     вместе с `dshagent` — оба слушают 3083; сейчас он `inactive` и `disabled`).

4. **Рестарт** (root):

   ```
   systemctl restart dshagent
   systemctl is-active dshagent   # active
   ```

5. **Постусловия** (без них выкат не принят):

   - `http://127.0.0.1:3083` отвечает, страница плагина «Волна твик» открывается,
     переключатели на месте;
   - тестовая отмена хода бота (запустить долгую фоновую bash-команду, нажать «Стоп»)
     даёт в `/home/dshagent/.dsh/dsh-tweaks/agent-guards.jsonl` строку с
     `"rule":"cancel-bg"` и `"outcome":"requested"` для задачи, а дочерний процесс
     исчезает в течение ~3 с после SIGTERM (при упорстве — после SIGKILL);
   - после перезапуска нет `guard-error`-потока в журнале (сбой загрузки виден сразу).

6. **После обновления HARNESS** (апдейтер может переустановить профиль): сверить
   `md5sum` файла в релизе с ожидаемым `c5332c18e46c29503b573b70210d3948`; при
   расхождении повторить шаги 4–5.

## Откат

```
cd /home/dshagent/.dsh/releases/volna-tweaks/1ceb567c94664d42f067f67ac429860994a59c08
cp -a tweaks/agent-guards-host.js.bak-pre-cancel-bg-<дата> tweaks/agent-guards-host.js
systemctl restart dshagent
```

Проверка отката: 3083 отвечает, страница плагина открывается, новых строк
`cancel-bg` в журнале нет, отмена хода больше не гасит фоновые задачи.
Откат без рестарта не действует: host-код уже загружен в память процесса.

## Область и ограничения

- Гасятся только bash-задачи сессии (`kind === 'bash'`, статусы `running`/`stopping`).
  Задачи без владельца, чужие сессии, фоновая отправка в терминал (`pty-send`) и
  фоновые `workflow` не трогаются; терминальные сессии и сабагенты — вне scope.
- Отмена хода гасит все незавершённые задачи сессии, включая запущенные в предыдущих
  ходах (продуктовое решение).
- `dshdev` — не обязательный шаг: инстанс `inactive` и `/home/dshdev` агенту
  недоступен (закрытые права); при необходимости — только под root и отдельным
  решением.
- Push/PR/merge из агента не делаются; ветку забирает руководитель.

## Как проверено до выката

- `node --check tweaks/agent-guards-host.js` — чисто.
- `node test/check-agent-guards.cjs` — 10/10 (регресс хука и fail-open).
- `node test/check-cancel-bg.cjs` — 20/20: kill для своих bash-задач (оба процесса
  мертвы ≤10 с), чужая сессия/задача без владельца живы, `pty-send`/`workflow` не
  гасятся, задача прошлого хода гасится, повторная отмена без двойного счёта,
  fail-open `outcome=error`, зависший kill → ≤2000 мс и `outcome=timeout`, журнал
  без команд и argv, `deactivate()` снимает подписку, имена события и полей сверены
  с константами плагина.
- Сквозная проверка «кнопка Стоп на живом агенте» — постусловие выката (шаг 5);
  до выката в ready-gate остаётся `not_reached`.
