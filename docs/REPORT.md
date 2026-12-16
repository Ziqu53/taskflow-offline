# Отчёт по практической работе №4.7

**Тема:** Offline-first архитектура, IndexedDB и очередь синхронизации  
**Проект:** TaskFlow · Node.js 24 · Express 5.3 · Microsoft Edge 159 (Chromium) · 16–17.12.2026

Практическая работа №4.7. Приложение работает **local-first**: UI читает и изменяет данные в IndexedDB, операции складываются в очередь **Outbox**, а движок синхронизации отправляет их на REST API строго FIFO. Сервер идемпотентен по клиентскому UUID. Чистые HTML/CSS/ES-модули, Node.js + Express, без сборки.

**Стек:** Node.js 24, Express 5.3, IndexedDB API, Service Worker, Cache Storage. Проверено в Microsoft Edge 159 (Chromium).

## Запуск

```powershell
npm install
npm start        # http://localhost:3000
npm test         # 3 теста: REST CRUD/идемпотентность/валидация + структура модулей
```

Открыть `http://localhost:3000`. DevTools → Application → IndexedDB → `offline-tracker-db` (`tasks`, `outbox`). Для сценария без сети: DevTools → Network → «Нет в сети» / Offline, либо просто остановить сервер (приложение продолжит работать, интерфейс покажет «Офлайн»).

## Структура

```text
offline-first-tracker/
├── server.js              # Express REST API, идемпотентность, атомарная запись data/tasks.json
├── data/tasks.json        # серверное хранилище (в репозитории — 5 примеров после проверок)
├── public/
│   ├── index.html         # интерфейс TaskFlow
│   ├── styles.css         # статусы pending/synced, адаптивный UI
│   ├── db.js              # Promise-обёртка IndexedDB: tasks + outbox
│   ├── sync.js            # движок Outbox: FIFO, isSyncing, retries, три метода
│   ├── app.js             # Optimistic UI, события сети, журнал, ручная/авто синхронизация
│   └── sw.js              # Service Worker: кэширует только App Shell, /api/* игнорирует
├── tests/server.test.js   # node:test
└── docs/
    ├── screenshots/       # 3 обязательных + сырые снимки страницы
    ├── logs/              # unit-tests.txt, browser-e2e.txt
    ├── tasks-after-sync.json  # состояние data/tasks.json после сквозной проверки
    └── REPORT.md / REPORT.pdf
```

## Часть 1. Идемпотентный API и IndexedDB

### `server.js`
- `express.json({limit:"64kb"})`, статика `public/`, API с `Cache-Control: no-store`.
- `data/tasks.json` — JSON-массив. Запись атомарная: временный файл + `fs.renameSync`. При старте данные загружаются из файла.
- **`GET /api/tasks`** → массив всех задач (сортировка по `updatedAt` новее выше).
- **`POST /api/tasks`** принимает `{id,title,priority,done,updatedAt}`. Если `id` уже есть — **не создаёт дубликат**, возвращает существующую запись со статусом **200** (даже если тело повторного запроса отличается). Новая запись → **201**. Валидация: непустые `id` и `title` (≤140), `priority ∈ {low,medium,high}`, корректный ISO `updatedAt`; ошибки → 400 с `{error}`.
- **`PATCH /api/tasks/:id`** — частично обновляет `title`, `done`, `priority`, `updatedAt`; 200 с обновлённой задачей, 404 если id отсутствует.
- **`DELETE /api/tasks/:id`** — **идемпотентно 204**: удаляет существующую либо ничего не делает для уже отсутствующей/повторного DELETE; файл перезаписывается только при реальном удалении.

Фрагмент идемпотентности:
```js
const existing = tasks.find((task) => task.id === id);
if (existing) return res.status(200).json(existing); // повторный POST — не дубль
```

### `public/db.js` — `offline-tracker-db`, `DB_VERSION = 1`
В `onupgradeneeded`: `tasks` (`keyPath:"id"`), `outbox` (`keyPath:"opId", autoIncrement:true`, индекс `taskId`). Все операции — Promise, завершаются по `tx.oncomplete`/`onerror`/`onabort`.

Обязательный API:
- `tasks`: `getAllTasks()`, `putTask(task)`, `deleteTaskLocal(id)`, `replaceAllSyncedTasks(serverTasks)`. Последняя в одной транзакции читает локальные записи, сохраняет все `syncStatus:"pending"` и только затем кладёт серверные задачи как `synced`, не перезатирая pending с тем же id.
- `outbox`: `enqueueOp(op)`, `getOutbox()` (сортировка по числовому `opId`), `removeOp(opId)`, `updateOp(op)`.

Дополнительные атомарные помощники:
- `commitLocalChange({task|deleteId, op})` — изменение `tasks` и добавление операции в `outbox` **в одной транзакции**: Optimistic UI либо фиксируется целиком, либо не меняется ничего.
- `markTaskSyncedIfNoPendingOps(taskId, serverTask)` — в одной транзакции проверяет, остались ли в outbox более новые операции этого `taskId`; только если очередь для задачи пуста, ставит `syncStatus:"synced"` и объединяет ответ сервера. Это предотвращает преждевременный зелёный бейдж, например после `CREATE`, пока для той же новой задачи ещё ждёт `UPDATE`.

`openDB()` кэширует соединение, обрабатывает `versionchange`/`close`. В `sync.js` **нет `await fetch` внутри транзакции**: `getOutbox()`/`updateOp()`/`removeOp()` завершаются, затем идёт сеть, затем новая транзакция записи.

## Часть 2. Local-first и App Shell

### `public/sw.js`
Кэш `taskflow-shell-v1`, `APP_SHELL = ["/","/index.html","/styles.css","/db.js","/sync.js","/app.js"]`. Install: `cache.addAll`, `skipWaiting`; activate: удаление старых `taskflow-shell-*`, `clients.claim`. Fetch: только GET своего origin; **если `pathname.startsWith("/api/")` — `return`, запрос идёт напрямую в сеть и не попадает в Cache Storage**. Остальное — Cache-First с network fallback; навигация офлайн получает закэшированный `/index.html`. Поэтому F5 без сети открывает интерфейс, а задачи читаются из IndexedDB.

### Optimistic UI (`app.js`)
Форма не вызывает `fetch` напрямую. Обработчики:
- **Создать:** `id = crypto.randomUUID()`, `title.trim()`, `priority`, `done:false`, `updatedAt = new Date().toISOString()`, `syncStatus:"pending"`. `commitLocalChange` кладёт задачу в `tasks` и операцию `{type:"CREATE",taskId:id,payload:task,createdAt:Date.now(),retries:0,lastAttemptAt:null,lastError:null}` в `outbox`. Немедленный `renderTasks()` — карточка уже на экране с бейджем **«Ожидает отправки»**.
- **Переключить чекбокс «Выполнено»:** локальная задача `{...task,done:!task.done,updatedAt:new Date().toISOString(),syncStatus:"pending"}`, в outbox `{type:"UPDATE",taskId:id,payload:updated,...}`; бейдж снова pending.
- **Удалить:** задача удаляется из `tasks` через `deleteTaskLocal` в той же транзакции, что добавляет `{type:"DELETE",taskId:id,payload:{id,title},...}`.
- После каждого действия: обновление DOM/счётчиков из IndexedDB, обновление счётчика очереди, запись в журнал, затем `runSync("action")` только если `navigator.onLine`.

UI:
- Шапка: бренд TaskFlow, статус SW, чип сети **«Онлайн» / «Офлайн»** (`navigator.onLine` + события `online`/`offline`).
- Тёмная карточка центра синхронизации: **«В очереди на отправку: N»**, прогресс-бар при N>0, кнопка **«Синхронизировать сейчас»** с состоянием «Синхронизируем…» и блокировкой на время работы, подсказка.
- Сводка: всего заявок, в работе, выполнено, ожидают отправки (`syncStatus:"pending"`).
- Карточка задачи: чекбокс, заголовок, цвет приоритета, бейдж **«Ожидает отправки»** (янтарный) или **«Синхронизировано»** (зелёный), дата, кнопка «× Удалить». Pending-задачи сортируются выше. Все данные выводятся через `textContent`/`createElement`.
- Справа: тёмный **«Журнал синхронизации» LIVE** с временем и цветными событиями + карточка `IndexedDB offline-tracker-db` с количеством записей `tasks` и операций `outbox`.

Примеры реальных записей журнала: `Офлайн: CREATE «Свернуть…» добавлена в очередь Outbox → 1 операций.`, `Офлайн: UPDATE «…» → выполнено — pending, очередь 3.`, `CREATE «…» → HTTP 201; операция удалена из outbox.`, `UPDATE «…» → HTTP 200; …`, `DELETE «…» → HTTP 204; …`, `Сеть восстановлена: отправлено 4 операций, ошибок 0. Очередь пуста.`

### Загрузка на старте
1. `getAllTasks()` из IndexedDB → немедленный `renderTasks()` — экран не пустой в офлайне.
2. `getOutbox()` → счётчик очереди.
3. Регистрация `/sw.js`, ожидание `navigator.serviceWorker.ready` и контроллера.
4. Если офлайн — журнал «Офлайн-режим…», на этом сетевые попытки прекращаются.
5. Если онлайн — сначала `runSync("startup")` (отправить накопленный outbox), затем `GET /api/tasks` и `replaceAllSyncedTasks`, **сохраняя pending**. Только после синхронизации подтягиваются серверные изменения — никакого `clear()` до отправки очереди.

## Часть 3. Движок `public/sync.js`

```js
let isSyncing = false;
export async function syncOutbox(onProgress) {
  if (isSyncing) { rerunRequested = true; return { skipped: true, busy: true }; }
  if (!navigator.onLine) return { skipped: true, offline: true };
  isSyncing = true;
  try {
    while (true) {
      const queue = await getOutbox();      // транзакция завершена
      if (!queue.length) break;
      const op = queue[0];                  // строгий FIFO по autoIncrement opId
      const result = await sendOperationToServer(op);
      if (!result.ok) {
        errors++;
        if (result.retryable) { op.retries++; op.lastAttemptAt = new Date().toISOString(); }
        op.lastError = result.error;
        await updateOp(op);
        await notify(...); break;           // сеть/5xx → цикл стоит, порядок сохранён
      }
      await removeOp(op.opId);
      await markTaskSyncedIfNoPendingOps(op.taskId, result.data);
      await notify(...);
    }
    return {...};
  } finally { isSyncing = false; /* при необходимости один отложенный rerun */ }
}
```

Отправка: `CREATE → POST /api/tasks` с полным `{id,title,priority,done,updatedAt}`; `UPDATE → PATCH /api/tasks/${encodeURIComponent(taskId)}` с обновлёнными полями; `DELETE → DELETE /api/tasks/${...}`. Успех — любой `response.ok` (201/200/204), операция удаляется из outbox; статус synced ставится только при отсутствии других операций данного taskId. 

Разделение ошибок:
- **Сетевые/временные:** `fetch` выбросил исключение (нет сети, сервер остановлен) или ответ 5xx/408/429 → `op.retries = Number(op.retries||0)+1`, `op.lastAttemptAt = ISO`, `op.lastError = текст`, `updateOp(op)` (отдельная транзакция) и `break` — остальные операции остаются ждать, FIFO не нарушается. UI не падает, бейджи остаются pending.
- **Логические:** 4xx (кроме временных) → `lastError`, `lastFailure:"logical"`, счётчик retries не увеличивается, цикл останавливается для разбирательства.
- Неизвестный тип операции → ошибка без отправки.

Защита от гонок: `isSyncing` выставляется **до первого await**; параллельные вызовы (online-event + клик + действие) получают `{skipped:true,busy:true}` и лишь ставят флаг отложенного повторного запуска. `onProgress` получает события `{kind:"sent"|"error",op,result,...}`; UI обновляет журнал, задачи и счётчик после каждой операции.

Триггеры: `window.addEventListener("online", …)` — автоматически `runSync("online")` без перезагрузки; `start()` при запуске; после каждого create/toggle/delete при `navigator.onLine===true`; вручную по кнопке «Синхронизировать сейчас». При offline ручной клик пишет в журнал, что операция отложена.

## Фактические проверки

### `npm test`
**3 / 3 pass**, лог `docs/logs/unit-tests.txt`: временный `DATA_FILE` (данные репозитория не затрагиваются): GET [] → POST 201 → повторный POST с тем же id и другим title **200 + исходная запись**, в массиве и файле ровно 1; PATCH 200 изменяет title/done/priority/updatedAt, PATCH несуществующего 404; DELETE 204, повторный DELETE 204, файл []; валидация 4 видов некорректного POST → 400 без сохранения; статическая проверка имён объектов/версии IndexedDB, API `db.js`, `isSyncing`, FIFO `queue[0]`, методов POST/PATCH/DELETE, инкремента retries/lastAttemptAt/markTaskSynced, SW кэширует App Shell и пропускает `/api/`.

### Реальный Edge E2E — `docs/logs/browser-e2e.txt`
**`ALL_OFFLINE_TRACKER_E2E_PASSED`**, `PAGEERRORS 0`, `CONSOLE_ERRORS 0`.

- Старт: 3 серверные задачи загружены, все `Синхронизировано`, `queue=0`, outbox `[]`; Cache Storage `taskflow-shell-v1` содержит `/`, `/app.js`, `/db.js`, `/index.html`, `/styles.css`, `/sync.js`, API-путей нет.
- **Офлайн:** созданы 2 новые заявки (`high` и `medium`), у второй сразу включён чекбокс «Выполнено», удалена старая заявка. Немедленно в UI: **офлайн**, **5 задач**, **2 pending** с бейджем «Ожидает отправки», **счётчик очереди 4**, у выполненных зачёркнутый заголовок. На сервере в этот момент по-прежнему 3 старые задачи — локальные изменения не требуют сети.
- IndexedDB после действий: `tasks` содержит 4 записи (2 pending, 2 synced), `outbox` — 4 записи с монотонными `opId=1..4`: `CREATE(idA)`, `CREATE(idB)`, `UPDATE(idB, done=true)`, `DELETE(oldId)`, `retries=0`, `lastAttemptAt=null`. Очередь в журнале: «Офлайн: CREATE…», «Офлайн: UPDATE…», «Офлайн: DELETE…».
- **F5 в офлайне:** Service Worker отдал оболочку; 4 локальные задачи на месте, 2 pending, очередь 4, отметка «Выполнено» сохранилась, удалённая задача не вернулась, IndexedDB выжила.
- **Возврат сети без перезагрузки:** автосинхронизация отправила 4 операции, `queue=0`, все 4/5 бейджей «Синхронизировано», pending 0, outbox пуст, логи содержат HTTP 201, 200, 204 и итог **«Сеть восстановлена: отправлено 4 операций, ошибок 0. Очередь пуста.»**. Серверный `data/tasks.json`: 4 уникальные задачи; созданная high осталась `done:false`, вторая medium `done:true`; удалённая отсутствует.
- **Идемпотентность:** два POST с одинаковым `id` подряд через `fetch` → **201**, затем **200**, вернулась та же запись; в `data/tasks.json` она в одном экземпляре (временно стало 5 всего при 4 исходных, дублей id нет). Два DELETE подряд → **204, 204**; временная запись убрана.
- **Headed Edge + DevTools:** выполнены ещё 2 офлайн-создания, toggle и удаление: UI показывал `Офлайн`, `В очереди на отправку: 4`, два pending-бейджа; DevTools IndexedDB `outbox` показывал 4 строки; после снятия Offline браузер сам (без ручного dispatch) отправил очередь: UI `Онлайн`, очередь 0, все 5 задач synced; вкладка Network с колонкой «Метод» показала **POST 201, POST 201, PATCH 200, DELETE 204**. После обновления таблицы DevTools `outbox`: **«Всего записей: 0 | Значение генератора ключей: 5»**. `data/tasks.json` финально содержит 5 уникальных задач.

### Скриншоты — `docs/screenshots/`
1. **`01-offline-outbox-indexeddb.png`** (1920×1080, настоящий экран Windows, headed Edge): слева TaskFlow без сети — чип **«Офлайн»**, hero **«В очереди на отправку: 4»**, карточки pending с бейджами **«Ожидает отправки»** (одна выполнена), видны журнал с событиями CREATE/UPDATE/DELETE и карточка IndexedDB `tasks=5`, `outbox=4`. Справа Application → IndexedDB → `offline-tracker-db` → `outbox` (индекс `taskId`) и таблица из **4 записей**: видны `{type:'CREATE', taskId:'eff58…'}`, второй CREATE, `UPDATE`, `DELETE`; внизу «Всего записей 4 | Значение генератора ключей 5».
2. **`02-online-outbox-empty.png`** (1920×1080, реальный экран): после автоматической синхронизации — чип **«Онлайн»**, **«В очереди на отправку: 0»**, все задачи с зелёным **«Синхронизировано»**, сводка «Ожидают отправки 0», журнал с отправленными HTTP 201/200/204 и итогом **«Сеть восстановлена: отправлено 4 операций, ошибок 0. Очередь пуста.»**, карточка IndexedDB `tasks=5`, `outbox=0`. Справа обновлённая таблица **outbox пуста**, внизу «Всего записей: 0 | Значение генератора ключей: 5».
3. **`03-network-sync-methods.png`** (1920×1080): DevTools → **Сеть** (запись активна) после восстановления связи; включена колонка **«Метод»**. В таблице среди начальной загрузки отчётливо видны строки синхронизации: **tasks POST 201**, **tasks POST 201**, **fab6…d2-b761… PATCH 200**, **4a77… DELETE 204**, затем GET 200. Слева интерфейс уже online/синхронизирован, журнал LIVE содержит те же HTTP-статусы. `docs/tasks-after-sync.json` и `data/tasks.json` — фактическое содержимое серверного файла после проверки (5 записей, уникальные id, две созданные в офлайне задачи с правильными priority/done, удалённой нет).

Дополнительно `offline-main.png`, `online-main.png` — сырые снимки страницы 1440×1000 без DevTools.

## Ответы на вопросы самопроверки

1. **Почему localStorage не подходит для полноценного Offline-first?** Синхронный API блокирует главный поток/UI; хранит только строки → JSON-сериализация всего массива на каждое изменение, отсутствие транзакций и индексов, гонки между вкладками; лимит ~5 МБ, нет Blob/структурированных объектов; **недоступен из Service Worker**, значит фоновая синхронизация не может читать/писать очередь. Для задач+outbox нужны асинхронность, транзакционность, достаточный объём и доступ из SW — это IndexedDB (localStorage годится для мелких настроек темы/фильтра).
2. **Cache Storage vs IndexedDB:** Cache Storage — хранилище пар `Request → Response` для HTTP-ресурсов (HTML/CSS/JS/иконки), управляется в основном Service Worker, идеален для App Shell; это не БД пользовательских сущностей, нельзя эффективно делать выборки/обновлять отдельные поля. IndexedDB — транзакционная объектная БД для структурированных изменяемых данных: tasks, очередь outbox, индексы, выборки, отметки synced/pending; доступна и из страницы, и из SW. В TaskFlow Cache Storage отдаёт оболочку офлайн, IndexedDB хранит сами заявки и изменения; API не кэшируется в Cache Storage.
3. **Почему нельзя `await fetch` внутри транзакции IndexedDB?** Транзакция авто-коммитится, когда стек событий пуст и больше нет активных запросов к БД. Ожидание сети — макрозадача, не связанная с IndexedDB; за время await транзакция успеет закрыться (`TransactionInactiveError` при следующем put/get), плюс долгий сетевой запрос блокировал бы работу с БД. Правильно: прочитать/записать в короткой транзакции, дождаться её `oncomplete`, выполнить `fetch`, затем открыть новую транзакцию на запись результата — так и сделано в `sync.js`.
4. **Зачем FIFO и остановка при сетевой ошибке?** Операции зависят по времени: для новой задачи сначала CREATE, потом UPDATE/DELETE; DELETE старой должен идти после её возможного UPDATE. Перестановка отправит UPDATE на несуществующую запись (404) или удалит задачу раньше создания. При обрыве сети нельзя «перепрыгивать» неудачную операцию: последующие тоже, скорее всего, не дойдут, а пропуск нарушит порядок. Увеличение retries, сохранение и `break` оставляет голову очереди на месте; при следующем online весь хвост уйдёт по порядку, серверные 2xx на повтор не создают дублей благодаря idempotency.
5. **Какую проблему решает клиентский UUID + проверка на сервере?** Клиент заранее генерирует `crypto.randomUUID()` до всякой сети, поэтому запись имеет стабильную идентичность в офлайне и между повторами. Если сеть оборвалась после обработки POST, но до получения ответа, клиент повторит тот же CREATE с тем же id; сервер увидит существующую запись и вернёт её 200 без дубликата. Это делает операции идемпотентными при at-least-once доставке, позволяет безопасно ретраить и привязывать UPDATE/DELETE к тому же id; DELETE также идемпотентен. Без клиентского id сервер при повторе создал бы новую запись с новым id.
6. **Создал в офлайне, закрыл вкладку, через час открыл с интернетом:** запись уже зафиксирована в IndexedDB `tasks` с `syncStatus:"pending"`, операция CREATE — в `outbox` (autoIncrement opId). IndexedDB переживает закрытие вкладки/браузера и хранится на диске. При следующем открытии `start()` сразу прочитает и отрисует задачу из IndexedDB, затем зарегистрирует/проверит SW; поскольку `navigator.onLine===true`, вызовет `runSync("startup")`: очередь прочитается в FIFO, POST с прежним UUID уйдёт на сервер (201 либо 200, если предыдущая попытка всё же дошла), запись пометится synced, outbox очистится; после успешной синхронизации `GET /api/tasks` обновит локальный список без потери pending. Ничего не потеряется и не задублируется.

## Примечания

- Скриншоты 01–03 — настоящие снимки экрана Windows из headed Edge с реальными DevTools. Для читаемости масштаб панели DevTools уменьшен; на 03 колонка «Метод» включена через контекстное меню заголовка Network. Старый GET-шум загрузки остался в таблице, строки синхронизации видны ниже: POST/POST/PATCH/DELETE.
- `data/tasks.json` в архиве — не пустая заготовка, а фактические 5 записей после E2E/headed-проверки (включая созданные офлайн). Для чистого старта можно заменить файл на `[]` и перезапустить сервер; приложение подхватит серверные задачи после первой загрузки. `docs/tasks-after-sync.json` — снимок того же состояния.
- `node_modules/` не входит в Git/архив (`.gitignore`); нужен `npm install`. `package-lock.json` зафиксирован.
- GitHub: подготовлен локальный репозиторий и коммит; удалённая публикация не выполнялась, так как доступ к GitHub не предоставлен. Можно создать публичный репозиторий и выполнить `git remote add origin <url>` + `git push -u origin main`.
