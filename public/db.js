/**
 * TaskFlow IndexedDB, версия 1.
 * tasks  (keyPath id)    — локальные заявки; syncStatus: 'pending' | 'synced'
 * outbox (keyPath opId)  — FIFO-очередь операций; autoIncrement opId задаёт строгий порядок.
 *
 * Все функции возвращают Promise. Внутри одной транзакции НЕТ await fetch:
 * сетевые запросы выполняет только sync.js, уже после завершения транзакций.
 */
export const DB_NAME = "offline-tracker-db";
export const DB_VERSION = 1;
const STORES = ["tasks", "outbox"];
let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("tasks")) db.createObjectStore("tasks", { keyPath: "id" });
      if (!db.objectStoreNames.contains("outbox")) {
        const outbox = db.createObjectStore("outbox", { keyPath: "opId", autoIncrement: true });
        outbox.createIndex("taskId", "taskId", { unique: false });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => { dbPromise = null; reject(request.error || new Error("Не удалось открыть IndexedDB")); };
    request.onblocked = () => reject(new Error("IndexedDB заблокирована другой вкладкой"));
  });
  return dbPromise;
}

/**
 * Выполняет одну операцию в транзакции указанного Object Store.
 * action(store) должна синхронно вернуть IDBRequest. Промис завершается по tx.oncomplete,
 * т.е. данные уже зафиксированы на диске браузера.
 */
export async function runStore(storeName, mode, action) {
  if (!STORES.includes(storeName)) throw new TypeError(`Неизвестный Object Store: ${storeName}`);
  const db = await openDB();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(storeName, mode);
    } catch (error) {
      reject(error);
      return;
    }
    const store = tx.objectStore(storeName);
    let result;
    let request;
    try {
      request = action(store);
      if (request) request.onsuccess = () => { result = request.result; };
    } catch (error) {
      try { tx.abort(); } catch { /* уже завершена */ }
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || request?.error || new Error("Ошибка транзакции IndexedDB"));
    tx.onabort = () => reject(tx.error || request?.error || new Error("Транзакция IndexedDB прервана"));
  });
}

// ── Object Store "tasks" ────────────────────────────────────────────────
export async function getAllTasks() {
  return (await runStore("tasks", "readonly", (store) => store.getAll())) || [];
}

export async function putTask(task) {
  return runStore("tasks", "readwrite", (store) => store.put(task));
}

export async function deleteTaskLocal(id) {
  return runStore("tasks", "readwrite", (store) => store.delete(id));
}

export async function getTask(id) {
  return runStore("tasks", "readonly", (store) => store.get(id));
}

/**
 * Заменяет синхронизированную часть локального списка серверными данными.
 * Локальные записи со статусом pending НЕ перезатираются: они сохраняются как есть
 * и имеют приоритет над одноимённой серверной записью до отправки Outbox.
 */
export async function replaceAllSyncedTasks(serverTasks) {
  const db = await openDB();
  const incoming = Array.isArray(serverTasks) ? serverTasks : [];
  return new Promise((resolve, reject) => {
    const tx = db.transaction("tasks", "readwrite");
    const store = tx.objectStore("tasks");
    const read = store.getAll();
    read.onerror = () => { try { tx.abort(); } catch { /* noop */ } reject(read.error); };
    read.onsuccess = () => {
      const local = read.result || [];
      const pending = local.filter((task) => task.syncStatus === "pending");
      const pendingIds = new Set(pending.map((task) => task.id));
      store.clear();
      for (const task of incoming) {
        if (!task || typeof task.id !== "string" || pendingIds.has(task.id)) continue;
        store.put({ id: task.id, title: task.title, priority: task.priority, done: Boolean(task.done), updatedAt: task.updatedAt, syncStatus: "synced" });
      }
      for (const task of pending) store.put(task);
    };
    tx.oncomplete = () => resolve({ serverCount: incoming.length });
    tx.onerror = () => reject(tx.error || new Error("Не удалось обновить локальный список"));
    tx.onabort = () => reject(tx.error || new Error("Транзакция обновления списка прервана"));
  });
}

// ── Object Store "outbox" ───────────────────────────────────────────────
export async function enqueueOp(op) {
  // opId НЕ передаём вручную: autoIncrement гарантирует монотонный FIFO-порядок.
  const { opId: _ignored, ...withoutId } = op || {};
  return runStore("outbox", "readwrite", (store) => store.add(withoutId));
}

export async function getOutbox() {
  const queue = (await runStore("outbox", "readonly", (store) => store.getAll())) || [];
  return queue.sort((a, b) => Number(a.opId) - Number(b.opId));
}

export async function removeOp(opId) {
  return runStore("outbox", "readwrite", (store) => store.delete(opId));
}

export async function updateOp(op) {
  return runStore("outbox", "readwrite", (store) => store.put(op));
}

/**
 * Атомарная локальная запись Optimistic UI:
 * изменение tasks + добавление операции в outbox в ОДНОЙ транзакции.
 * Либо фиксируются оба изменения, либо ни одного.
 */
export async function commitLocalChange({ task = null, deleteId = null, op }) {
  if (!op || typeof op !== "object") throw new TypeError("commitLocalChange: нужна операция outbox");
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["tasks", "outbox"], "readwrite");
    const tasksStore = tx.objectStore("tasks");
    const outboxStore = tx.objectStore("outbox");
    let addRequest;
    try {
      if (task) tasksStore.put(task);
      if (deleteId !== null) tasksStore.delete(deleteId);
      const { opId: _ignored, ...withoutId } = op;
      addRequest = outboxStore.add(withoutId);
    } catch (error) {
      try { tx.abort(); } catch { /* noop */ }
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(addRequest.result);
    tx.onerror = () => reject(tx.error || addRequest.error || new Error("Не удалось сохранить локальное изменение"));
    tx.onabort = () => reject(tx.error || addRequest.error || new Error("Локальная транзакция прервана"));
  });
}

/**
 * После успешной отправки операции: помечает задачу synced, только если в outbox
 * больше нет других (более новых) операций для этого taskId. Проверка и запись — в одной транзакции.
 */
export async function markTaskSyncedIfNoPendingOps(taskId, serverTask = null) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["tasks", "outbox"], "readwrite");
    const tasksStore = tx.objectStore("tasks");
    const outboxStore = tx.objectStore("outbox");
    let marked = false;
    let blockedByPending = false;
    const queueReq = outboxStore.getAll();
    queueReq.onerror = () => { try { tx.abort(); } catch { /* noop */ } reject(queueReq.error); };
    queueReq.onsuccess = () => {
      blockedByPending = queueReq.result.some((op) => op.taskId === taskId);
      if (blockedByPending) return;
      const getReq = tasksStore.get(taskId);
      getReq.onsuccess = () => {
        const local = getReq.result;
        if (!local) return; // задача удалена локально — ничего не помечаем
        const merged = {
          ...local,
          ...(serverTask && typeof serverTask === "object" ? serverTask : {}),
          id: local.id,
          syncStatus: "synced",
        };
        tasksStore.put(merged);
        marked = true;
      };
    };
    tx.oncomplete = () => resolve({ marked, blockedByPending });
    tx.onerror = () => reject(tx.error || queueReq.error || new Error("Не удалось обновить статус задачи"));
    tx.onabort = () => reject(tx.error || queueReq.error || new Error("Транзакция статуса прервана"));
  });
}
