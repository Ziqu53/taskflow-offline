/**
 * Движок синхронизации Outbox.
 * - строгий FIFO: всегда берём первый элемент очереди по autoIncrement opId;
 * - isSyncing защищает от параллельного запуска (online-event + кнопка + действие);
 * - сетевые/5xx ошибки увеличивают retries, сохраняют lastAttemptAt и ОСТАНАВЛИВАЮТ цикл;
 * - 2xx удаляет операцию и помечает задачу synced, только если для неё нет более новых операций.
 * ВАЖНО: все транзакции IndexedDB завершаются до await fetch; fetch никогда не вызывается внутри транзакции.
 */
import { getOutbox, removeOp, updateOp, markTaskSyncedIfNoPendingOps } from "./db.js";

let isSyncing = false;
let rerunRequested = false;
let lastProgress = null;

export function isSyncInProgress() {
  return isSyncing;
}

async function sendOperationToServer(op) {
  const base = "/api/tasks";
  let url = base;
  let options = { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" } };
  if (op.type === "CREATE") {
    const p = op.payload || {};
    options.body = JSON.stringify({ id: p.id || op.taskId, title: p.title, priority: p.priority, done: Boolean(p.done), updatedAt: p.updatedAt });
  } else if (op.type === "UPDATE") {
    const p = op.payload || {};
    url = `${base}/${encodeURIComponent(op.taskId)}`;
    options = { method: "PATCH", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ title: p.title, priority: p.priority, done: Boolean(p.done), updatedAt: p.updatedAt }) };
  } else if (op.type === "DELETE") {
    url = `${base}/${encodeURIComponent(op.taskId)}`;
    options = { method: "DELETE", headers: { Accept: "application/json" } };
  } else {
    return { ok: false, retryable: false, status: 0, error: `Неизвестный тип операции: ${op.type}` };
  }

  let response;
  try {
    response = await fetch(url, { ...options, cache: "no-store" });
  } catch (error) {
    return { ok: false, retryable: true, status: 0, error: `Сеть недоступна (${error.name || "fetch error"})` };
  }

  if (response.ok) {
    let data = null;
    if (response.status !== 204) {
      try { data = await response.json(); } catch { /* успешный ответ без JSON — не ошибка */ }
    }
    return { ok: true, status: response.status, data };
  }

  if (response.status >= 500 || response.status === 408 || response.status === 429) {
    return { ok: false, retryable: true, status: response.status, error: `Сервер временно недоступен: HTTP ${response.status}` };
  }

  let detail = "";
  try {
    const body = await response.json();
    detail = body?.error || "";
  } catch { /* тело не JSON */ }
  return { ok: false, retryable: false, status: response.status, error: `Логическая ошибка HTTP ${response.status}${detail ? `: ${detail}` : ""}` };
}

async function notify(onProgress, event) {
  try { await onProgress?.(event); } catch (error) { console.warn("[sync] onProgress threw:", error); }
}

export async function syncOutbox(onProgress) {
  if (isSyncing) {
    rerunRequested = true;
    if (onProgress) lastProgress = onProgress;
    return { skipped: true, busy: true };
  }
  if (!navigator.onLine) return { skipped: true, offline: true };

  isSyncing = true;
  if (onProgress) lastProgress = onProgress;
  let sent = 0;
  let errors = 0;
  let stopped = false;
  try {
    while (true) {
      const queue = await getOutbox(); // транзакция чтения уже завершена
      if (!queue.length) break;
      const op = queue[0]; // строгий FIFO: только самая старая операция
      const result = await sendOperationToServer(op); // fetch вне транзакции

      if (!result.ok) {
        errors += 1;
        stopped = true;
        if (result.retryable) {
          op.retries = Number(op.retries || 0) + 1;
          op.lastAttemptAt = new Date().toISOString();
          op.lastError = result.error;
        } else {
          op.lastAttemptAt = new Date().toISOString();
          op.lastError = result.error;
          op.lastFailure = "logical";
        }
        await updateOp(op); // отдельная транзакция записи после ответа сервера
        await notify(onProgress, { kind: "error", op, result, sent, errors });
        break; // остальные операции ждут: порядок FIFO не нарушается
      }

      sent += 1;
      await removeOp(op.opId);
      // Проверка отсутствия более новых операций для taskId и запись status='synced' — атомарно.
      const status = await markTaskSyncedIfNoPendingOps(op.taskId, result.data);
      const remaining = await getOutbox();
      await notify(onProgress, { kind: "sent", op, result, sent, errors, status, remaining: remaining.length });
    }
    const remaining = await getOutbox();
    return { skipped: false, ok: !stopped && errors === 0, sent, errors, stopped, remaining: remaining.length };
  } finally {
    isSyncing = false;
    if (rerunRequested) {
      rerunRequested = false;
      if (navigator.onLine) {
        const callback = lastProgress;
        queueMicrotask(() => { syncOutbox(callback).catch((error) => console.warn("[sync] rerun failed:", error)); });
      }
    }
  }
}
