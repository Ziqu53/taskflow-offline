import {
  getAllTasks, getOutbox, commitLocalChange, replaceAllSyncedTasks,
} from "./db.js";
import { syncOutbox } from "./sync.js";

const $ = (id) => document.getElementById(id);
const state = { tasks: [], outbox: [], online: Boolean(navigator.onLine), syncing: false, resyncRequested: false, swReady: false, toastTimer: null };
const PRIORITY_LABEL = { high: "Высокий", medium: "Средний", low: "Низкий" };

function shortTitle(title, max = 36) {
  const text = String(title || "заявка");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function showToast(text) {
  const toast = $("toast");
  toast.textContent = text;
  toast.classList.add("show");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function appendLog(text, tone = "info") {
  const list = $("syncLog");
  const entry = document.createElement("li");
  entry.className = `log-entry ${tone}`;
  const time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const dot = document.createElement("span");
  dot.className = "log-dot";
  const copy = document.createElement("p");
  copy.textContent = text;
  entry.append(time, dot, copy);
  list.prepend(entry);
  while (list.children.length > 60) list.lastElementChild.remove();
}

function formatTaskTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("ru-RU", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

const filters = { status: "all", priority: "all", view: "list" };

function updateButtons(group, field) {
  for (const button of $(group).querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset[field] === filters[field]));
  }
}

function updateFilters() {
  updateButtons("statusFilters", "status");
  updateButtons("priorityFilters", "priority");
  updateButtons("views", "view");
  $("mobileStatus").value = filters.status;
  $("mobilePriority").value = filters.priority;
  const labels = [];
  if (filters.status !== "all") labels.push($("mobileStatus").selectedOptions[0].textContent);
  if (filters.priority !== "all") labels.push(PRIORITY_LABEL[filters.priority] + " приоритет");
  if ($("search").value.trim()) labels.push("Поиск по названию");
  $("filterSummary").textContent = labels.join(" · ");
  $("activeFilters").hidden = !labels.length;
}

function resetFilters() {
  $("search").value = "";
  filters.priority = "all";
  filters.status = "all";
  updateFilters();
}

function bindFilters() {
  const now = new Date();
  $("today").dateTime = now.toISOString();
  $("today").textContent = now.toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" });
  $("search").addEventListener("input", renderTasks);
  $("clearFilters").addEventListener("click", () => {
    resetFilters();
    renderTasks();
  });
  for (const [select, key] of [["mobileStatus", "status"], ["mobilePriority", "priority"]]) {
    $(select).addEventListener("change", (event) => {
      filters[key] = event.target.value;
      renderTasks();
    });
  }
  for (const [group, key] of [["statusFilters", "status"], ["priorityFilters", "priority"], ["views", "view"]]) {
    $(group).addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const value = button.dataset[key];
      filters[key] = key === "priority" && filters.priority === value ? "all" : value;
      renderTasks();
    });
  }
}

function matchesTask(task, query) {
  if (filters.status === "done" && !task.done) return false;
  if (filters.status === "active" && task.done) return false;
  if (filters.status === "pending" && task.syncStatus !== "pending") return false;
  if (filters.priority !== "all" && task.priority !== filters.priority) return false;
  return task.title.toLowerCase().includes(query);
}

function createColumn(done, count) {
  const group = document.createElement("section");
  group.className = done ? "column completed" : "column";
  const head = document.createElement("h2");
  head.textContent = done ? "Выполнены" : "В работе";
  const badge = document.createElement("span");
  badge.textContent = count;
  head.append(badge);
  group.append(head);
  if (!count) {
    const empty = document.createElement("p");
    empty.textContent = "Нет заявок";
    group.append(empty);
  }
  return group;
}

function renderTasks() {
  const list = $("taskList");
  const focus = document.activeElement;
  const focusedTask = focus.closest(".task-card")?.dataset.id;
  const wasToggle = focus.matches(".task-toggle");
  list.replaceChildren();
  updateFilters();
  const tasks = [...state.tasks].sort((a, b) => {
    const pendingDiff = Number(b.syncStatus === "pending") - Number(a.syncStatus === "pending");
    return pendingDiff || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
  const pending = tasks.filter((task) => task.syncStatus === "pending").length;
  const done = tasks.filter((task) => task.done).length;
  const percent = tasks.length ? Math.round(done * 100 / tasks.length) : 0;
  $("statTotal").textContent = tasks.length;
  $("statActive").textContent = tasks.length - done;
  $("statDone").textContent = done;
  $("statPending").textContent = pending;
  $("dbTasksCount").textContent = tasks.length;
  $("percent").textContent = percent + "%";
  $("progressBar").value = percent;
  $("progressCopy").textContent = `Готово ${done} из ${tasks.length}`;
  for (const key of Object.keys(PRIORITY_LABEL)) {
    $("count-" + key).textContent = tasks.filter((task) => task.priority === key).length;
  }
  const query = $("search").value.trim().toLowerCase();
  const visible = tasks.filter((task) => matchesTask(task, query));
  $("boardTotal").textContent = visible.length;
  const board = filters.view === "board" && visible.length > 0;
  list.classList.toggle("columns", board);
  if (!visible.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = tasks.length ? "Заявок не найдено. Измените поиск или сбросьте фильтры." : "Заявок пока нет. Нажмите «Новая заявка», чтобы добавить первую.";
    list.appendChild(empty);
    return;
  }
  const columns = [];
  if (board) {
    const doneCount = visible.filter((task) => task.done).length;
    columns.push(createColumn(false, visible.length - doneCount), createColumn(true, doneCount));
    list.append(...columns);
  }
  for (const task of visible) {
    const card = createCard(task);
    const parent = board ? columns[Number(Boolean(task.done))] : list;
    parent.append(card);
    if (task.id === focusedTask) {
      card.querySelector(wasToggle ? ".task-toggle" : ".task-delete").focus({ preventScroll: true });
    }
  }
}

function createCard(task) {
  const pendingTask = task.syncStatus === "pending";
  const card = document.createElement("article");
  card.className = `task-card priority-${task.priority || "medium"} ${pendingTask ? "pending" : "synced"}${task.done ? " is-done" : ""}`;
  card.dataset.id = task.id;
  card.dataset.sync = task.syncStatus || "synced";

  const checkWrap = document.createElement("div");
  checkWrap.className = "task-check";
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.className = "task-toggle";
  toggle.checked = Boolean(task.done);
  toggle.setAttribute("aria-label", `${task.done ? "Снять отметку выполнения" : "Отметить выполненной"}: ${task.title}`);
  checkWrap.appendChild(toggle);

  const main = document.createElement("div");
  main.className = "task-main";
  const title = document.createElement("h3");
  title.className = "task-title";
  title.textContent = task.title;
  const meta = document.createElement("div");
  meta.className = "task-meta";
  const priority = document.createElement("span");
  priority.className = `priority-badge ${task.priority}`;
  priority.textContent = PRIORITY_LABEL[task.priority] || "Средний";
  priority.title = priority.textContent + " приоритет";
  const sync = document.createElement("span");
  sync.className = `sync-badge ${pendingTask ? "pending" : "synced"}`;
  sync.textContent = pendingTask ? "Ожидает отправки" : "Синхронизировано";
  const time = document.createElement("span");
  time.className = "task-time";
  time.textContent = formatTaskTime(task.updatedAt);
  time.title = task.updatedAt;
  meta.append(priority, sync, time);
  main.append(title, meta);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "task-delete";
  remove.dataset.action = "delete";
  remove.setAttribute("aria-label", `Удалить заявку: ${task.title}`);
  remove.title = "Удалить заявку";
  remove.append($("trashIcon").content.cloneNode(true));
  card.append(checkWrap, main, remove);
  return card;
}

function updateSyncControls() {
  const button = $("syncNowBtn");
  button.disabled = state.syncing;
  button.classList.toggle("busy", state.syncing);
  $("syncButtonLabel").textContent = state.syncing ? "Синхронизируем…" : "Синхронизировать сейчас";
  const count = state.outbox.length;
  $("queueSubtext").textContent = count ? "Ожидают отправки" : "Все изменения на сервере";
  if (state.syncing) $("syncHint").textContent = "Отправляем изменения по порядку.";
  else if (!state.online) $("syncHint").textContent = "Отправка продолжится, когда появится сеть.";
  else if (count) $("syncHint").textContent = "Изменения сохранены на этом устройстве. Повторите отправку.";
  else $("syncHint").textContent = "Новые изменения отправляются автоматически.";
}

async function refreshQueue() {
  state.outbox = await getOutbox();
  const count = state.outbox.length;
  $("queueCount").textContent = String(count);
  $("dbOutboxCount").textContent = String(count);
  document.querySelector(".control-card").classList.toggle("has-queue", count > 0);
  updateSyncControls();
  return count;
}

function setNetworkStatus(online) {
  state.online = Boolean(online);
  $("networkStatus").classList.toggle("online", state.online);
  $("networkStatus").classList.toggle("offline", !state.online);
  $("networkLabel").textContent = state.online ? "Онлайн" : "Офлайн";
  updateSyncControls();
}

function setSwStatus(text, ready = false) {
  const chip = $("swStatus");
  chip.querySelector("span").textContent = text;
  chip.classList.toggle("ready", ready);
}

function waitForController(timeoutMs = 1800) {
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve(value);
    };
    const onChange = () => finish(Boolean(navigator.serviceWorker.controller));
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    setTimeout(() => finish(Boolean(navigator.serviceWorker.controller)), timeoutMs);
  });
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    setSwStatus("SW не поддерживается");
    return false;
  }
  try {
    setSwStatus("SW регистрируется…");
    const registration = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
    const scope = new URL(registration.scope).pathname;
    $("swStatus").title = `TaskFlow Service Worker · scope ${scope}`;
    await navigator.serviceWorker.ready;
    state.swReady = await waitForController();
    setSwStatus(state.swReady ? `SW активен · scope ${scope}` : "SW готов", state.swReady);
    return true;
  } catch (error) {
    setSwStatus("SW недоступен");
    appendLog(`Service Worker не зарегистрирован: ${error.message}`, "error");
    return false;
  }
}

function opTitle(op) {
  return shortTitle(op.payload?.title || state.tasks.find((task) => task.id === op.taskId)?.title || op.taskId);
}

async function handleSyncProgress(event) {
  if (event.kind === "sent") {
    const suffix = event.status?.blockedByPending ? " У задачи остались более новые операции — статус останется pending." : "";
    appendLog(`${event.op.type} «${opTitle(event.op)}» → HTTP ${event.result.status}; операция удалена из outbox.${suffix}`, "success");
    state.tasks = await getAllTasks();
    renderTasks();
    await refreshQueue();
  } else if (event.kind === "error") {
    const retryInfo = event.result.retryable ? ` retries=${event.op.retries}, lastAttemptAt=${event.op.lastAttemptAt}` : " логическая ошибка, повторы не увеличиваем";
    appendLog(`${event.op.type} «${opTitle(event.op)}»: ${event.result.error}.${retryInfo}. Цикл остановлен, FIFO сохранён.`, "error");
    state.tasks = await getAllTasks();
    renderTasks();
    await refreshQueue();
  }
}

async function runSync(reason = "manual") {
  if (state.syncing) {
    state.resyncRequested = true;
    return { skipped: true, busy: true };
  }
  if (!navigator.onLine) {
    if (reason === "manual") {
      appendLog("Офлайн: синхронизация отложена. Операции остаются в IndexedDB → outbox.", "wait");
      showToast("Офлайн: отправим очередь автоматически, когда появится сеть.");
    }
    return { skipped: true, offline: true };
  }
  state.syncing = true;
  updateSyncControls();
  let summary;
  try {
    summary = await syncOutbox(handleSyncProgress);
    const remaining = (await getOutbox()).length;
    if (summary.busy || summary.skipped) {
      state.resyncRequested = true;
      return summary;
    }
    if (summary.sent > 0) {
      if (summary.errors > 0 || summary.stopped) {
        appendLog(`Синхронизация приостановлена: отправлено ${summary.sent}, ошибок ${summary.errors}, осталось в очереди ${remaining}.`, "error");
        showToast(`Синхронизация приостановлена: ${remaining} операций ждут сеть.`);
      } else {
        appendLog(reason === "online"
          ? `Связь восстановлена. Отправлено операций — ${summary.sent}. Очередь пуста.`
          : `Синхронизация завершена. Отправлено операций — ${summary.sent}.`, "done");
        showToast(`Синхронизировано операций: ${summary.sent}. Очередь пуста.`);
        await pullServerTasks({ quiet: true });
      }
    } else if (summary.errors > 0 || summary.stopped) {
      appendLog(`Синхронизация остановлена: ошибок ${summary.errors}, осталось в очереди ${remaining}. Ждём восстановления сети.`, "error");
    } else if (reason === "manual" || reason === "online") {
      appendLog(reason === "online" ? "Сеть восстановлена. Очередь пуста — всё уже синхронизировано." : "Очередь пуста — всё уже синхронизировано.", "info");
      showToast("Очередь пуста — всё уже синхронизировано.");
    }
    state.tasks = await getAllTasks();
    renderTasks();
    await refreshQueue();
    return summary;
  } catch (error) {
    appendLog(`Ошибка движка синхронизации: ${error.message}`, "error");
    showToast(`Ошибка синхронизации: ${error.message}`);
    return { error: error.message };
  } finally {
    state.syncing = false;
    updateSyncControls();
    if (state.resyncRequested) {
      state.resyncRequested = false;
      if (navigator.onLine) queueMicrotask(() => { void runSync("action"); });
    }
  }
}

async function pullServerTasks({ quiet = false } = {}) {
  if (!navigator.onLine) return false;
  try {
    const response = await fetch("/api/tasks", { cache: "no-store", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const serverTasks = await response.json();
    await replaceAllSyncedTasks(serverTasks);
    state.tasks = await getAllTasks();
    renderTasks();
    if (!quiet) appendLog(`Получено с сервера · ${serverTasks.length}. Локальные изменения сохранены.`, "info");
    return true;
  } catch (error) {
    if (!quiet) appendLog(`GET /api/tasks недоступен: ${error.message}. Используем локальные данные.`, "error");
    return false;
  }
}

async function createTask(title, priority) {
  const now = new Date().toISOString();
  const task = { id: crypto.randomUUID(), title: title.trim(), priority: priority in PRIORITY_LABEL ? priority : "medium", done: false, updatedAt: now, syncStatus: "pending" };
  const op = { type: "CREATE", taskId: task.id, payload: { ...task }, createdAt: Date.now(), retries: 0, lastAttemptAt: null, lastError: null };
  await commitLocalChange({ task, op });
  state.tasks = await getAllTasks();
  renderTasks();
  const count = await refreshQueue();
  appendLog(`${navigator.onLine ? "" : "Офлайн: "}CREATE «${shortTitle(task.title)}» · в очереди ${count}.`, navigator.onLine ? "info" : "wait");
  return task;
}

async function toggleTask(id) {
  const task = state.tasks.find((item) => item.id === id);
  if (!task) return;
  const updated = { ...task, done: !task.done, updatedAt: new Date().toISOString(), syncStatus: "pending" };
  const op = { type: "UPDATE", taskId: id, payload: { ...updated }, createdAt: Date.now(), retries: 0, lastAttemptAt: null, lastError: null };
  await commitLocalChange({ task: updated, op });
  state.tasks = await getAllTasks();
  renderTasks();
  const count = await refreshQueue();
  appendLog(`${navigator.onLine ? "" : "Офлайн: "}UPDATE «${shortTitle(task.title)}» → ${updated.done ? "выполнено" : "снова в работе"} — pending, очередь ${count}.`, navigator.onLine ? "info" : "wait");
}

async function deleteTask(id) {
  const task = state.tasks.find((item) => item.id === id);
  if (!task) return;
  const op = { type: "DELETE", taskId: id, payload: { id, title: task.title }, createdAt: Date.now(), retries: 0, lastAttemptAt: null, lastError: null };
  await commitLocalChange({ deleteId: id, op });
  state.tasks = await getAllTasks();
  renderTasks();
  const count = await refreshQueue();
  appendLog(`${navigator.onLine ? "" : "Офлайн: "}DELETE «${shortTitle(task.title)}» · в очереди ${count}.`, navigator.onLine ? "info" : "wait");
}

function bindUi() {
  bindFilters();
  const dialog = $("composer");
  $("openComposer").addEventListener("click", () => {
    $("formError").textContent = "";
    dialog.showModal();
  });
  for (const button of dialog.querySelectorAll('button[type="button"]')) {
    button.addEventListener("click", () => dialog.close());
  }
  $("taskTitle").addEventListener("input", (event) => event.target.setCustomValidity(""));
  $("taskForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("taskTitle");
    const title = input.value.trim();
    if (!title) {
      input.setCustomValidity("Введите название заявки.");
      input.reportValidity();
      return;
    }
    const button = $("addTaskBtn");
    button.disabled = true;
    let shouldSync = false;
    try {
      await createTask(title, $("taskPriority").value);
      resetFilters();
      renderTasks();
      dialog.close();
      input.value = "";
      $("taskPriority").value = "medium";
      shouldSync = navigator.onLine;
      showToast(navigator.onLine ? "Заявка сохранена локально и отправляется на сервер." : "Заявка сохранена в IndexedDB. Ожидает отправки.");
    } catch (error) {
      appendLog(`Не удалось создать заявку локально: ${error.message}`, "error");
      $("formError").textContent = `Не удалось сохранить заявку. ${error.message}`;
    } finally {
      button.disabled = false;
      if (dialog.open) input.focus();
    }
    if (shouldSync) await runSync("action");
  });

  $("taskList").addEventListener("change", async (event) => {
    const toggle = event.target.closest(".task-toggle");
    if (!toggle) return;
    const card = toggle.closest(".task-card");
    try {
      await toggleTask(card.dataset.id);
      showToast(toggle.checked ? "Отмечено выполненным. Изменение в очереди." : "Возвращено в работу. Изменение в очереди.");
      if (navigator.onLine) await runSync("action");
    } catch (error) {
      appendLog(`Не удалось переключить статус: ${error.message}`, "error");
      renderTasks();
    }
  });

  $("taskList").addEventListener("click", async (event) => {
    const button = event.target.closest('button[data-action="delete"]');
    if (!button) return;
    const card = button.closest(".task-card");
    try {
      await deleteTask(card.dataset.id);
      showToast("Заявка удалена локально. DELETE добавлен в очередь.");
      if (navigator.onLine) await runSync("action");
    } catch (error) {
      appendLog(`Не удалось удалить заявку: ${error.message}`, "error");
      renderTasks();
    }
  });

  $("syncNowBtn").addEventListener("click", () => { void runSync("manual"); });

  window.addEventListener("online", () => {
    setNetworkStatus(true);
    appendLog("Сеть восстановлена: запускаем автосинхронизацию Outbox…", "success");
    showToast("Сеть вернулась — синхронизируем очередь.");
    void runSync("online");
  });
  window.addEventListener("offline", () => {
    setNetworkStatus(false);
    appendLog("Сеть недоступна. Сохраняем изменения на устройстве.", "wait");
    showToast("Сеть недоступна. TaskFlow продолжает работать локально.");
  });
}

async function start() {
  bindUi();
  setNetworkStatus(navigator.onLine);
  try {
    state.tasks = await getAllTasks();
    renderTasks();
    await refreshQueue();
    appendLog(`База IndexedDB открыта. Заявок — ${state.tasks.length}, операций в очереди — ${state.outbox.length}.`, "info");
  } catch (error) {
    appendLog(`IndexedDB недоступна: ${error.message}`, "error");
    $("taskList").textContent = "Не удалось открыть локальную базу IndexedDB. Проверьте настройки браузера.";
    return;
  }
  const swPromise = registerServiceWorker();
  if (!navigator.onLine) {
    appendLog("Офлайн-режим: показываем данные из IndexedDB. Сервер не нужен для работы интерфейса.", "wait");
    await swPromise;
    return;
  }
  await swPromise;
  await runSync("startup");
  await pullServerTasks();
  updateSyncControls();
}

void start();
