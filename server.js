const express = require("express");
const fs = require("node:fs");
const path = require("node:path");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "tasks.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const PRIORITIES = new Set(["low", "medium", "high"]);

app.disable("x-powered-by");
app.set("etag", false);
app.use(express.json({ limit: "64kb" }));

fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });

function readTasks() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    console.warn(`[storage] Не удалось прочитать ${DATA_FILE}: ${error.message}`);
    return [];
  }
}

function writeTasks(tasks) {
  // Атомарная замена файла: временный файл + rename в пределах одной папки.
  const temporary = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(tasks, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, DATA_FILE);
}

let tasks = readTasks();

function cleanTitle(value) {
  if (typeof value !== "string") throw new TypeError("title должен быть строкой");
  const title = value.trim().replace(/\s+/g, " ");
  if (!title) throw new TypeError("title не может быть пустым");
  if (title.length > 140) throw new TypeError("title не длиннее 140 символов");
  return title;
}

function cleanPriority(value, fallback = "medium") {
  if (value === undefined) return fallback;
  if (!PRIORITIES.has(value)) throw new TypeError("priority: допустимо low | medium | high");
  return value;
}

function cleanUpdatedAt(value) {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new TypeError("updatedAt должен быть ISO-строкой даты");
  return new Date(value).toISOString();
}

function apiError(res, status, message) {
  return res.status(status).json({ error: message });
}

app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// GET /api/tasks — все задачи, новые/изменённые выше.
app.get("/api/tasks", (_req, res) => {
  res.json([...tasks].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))));
});

// POST /api/tasks — создать; повтор с тем же id идемпотентно вернёт существующую запись (200), не дубль.
app.post("/api/tasks", (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body.id !== "string" || !body.id.trim()) throw new TypeError("id обязателен (UUID клиента)");
    const id = body.id.trim();
    if (id.length > 100) throw new TypeError("id слишком длинный");
    const existing = tasks.find((task) => task.id === id);
    if (existing) {
      console.log(`[idempotency] POST /api/tasks ${id} → 200 existing (дубль не создан)`);
      return res.status(200).json(existing);
    }
    const task = {
      id,
      title: cleanTitle(body.title),
      priority: cleanPriority(body.priority, "medium"),
      done: Boolean(body.done),
      updatedAt: cleanUpdatedAt(body.updatedAt),
    };
    tasks.push(task);
    writeTasks(tasks);
    console.log(`[api] POST /api/tasks ${id} → 201 created`);
    return res.status(201).json(task);
  } catch (error) {
    return apiError(res, 400, error.message);
  }
});

// PATCH /api/tasks/:id — частичное обновление title / done / priority / updatedAt.
app.patch("/api/tasks/:id", (req, res) => {
  try {
    const task = tasks.find((item) => item.id === req.params.id);
    if (!task) return apiError(res, 404, "Задача не найдена");
    const body = req.body || {};
    const updated = {
      ...task,
      ...(body.title !== undefined ? { title: cleanTitle(body.title) } : {}),
      ...(body.done !== undefined ? { done: Boolean(body.done) } : {}),
      ...(body.priority !== undefined ? { priority: cleanPriority(body.priority, task.priority) } : {}),
      ...(body.updatedAt !== undefined ? { updatedAt: cleanUpdatedAt(body.updatedAt) } : { updatedAt: new Date().toISOString() }),
    };
    tasks = tasks.map((item) => (item.id === task.id ? updated : item));
    writeTasks(tasks);
    console.log(`[api] PATCH /api/tasks/${task.id} → 200 updated`);
    return res.status(200).json(updated);
  } catch (error) {
    return apiError(res, 400, error.message);
  }
});

// DELETE /api/tasks/:id — идемпотентно: отсутствие записи тоже успех (204).
app.delete("/api/tasks/:id", (req, res) => {
  const before = tasks.length;
  tasks = tasks.filter((task) => task.id !== req.params.id);
  if (tasks.length !== before) writeTasks(tasks);
  console.log(`[api] DELETE /api/tasks/${req.params.id} → 204 ${before === tasks.length ? "already absent" : "deleted"}`);
  return res.status(204).end();
});

const staticOptions = {
  dotfiles: "ignore",
  setHeaders(res, filePath) {
    if (filePath.endsWith("sw.js") || filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    if (filePath.endsWith("sw.js")) res.setHeader("Service-Worker-Allowed", "/");
  },
};
app.use(express.static(PUBLIC_DIR, staticOptions));

app.use((req, res) => {
  if (req.path.startsWith("/api/")) return apiError(res, 404, "API-маршрут не найден");
  return res.status(404).type("text/plain; charset=utf-8").send("404 · Страница не найдена. Вернитесь в TaskFlow: /");
});

// Ошибки парсинга JSON и прочие исключения Express не должны ронять сервер.
app.use((error, _req, res, _next) => {
  const status = error.status || 500;
  if (status >= 500) console.error(error);
  return res.status(status).json({ error: status === 400 ? "Некорректный JSON в теле запроса" : error.message || "Внутренняя ошибка" });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`TaskFlow: http://localhost:${PORT}`);
    console.log(`Данные: ${DATA_FILE} · загружено задач: ${tasks.length}`);
  });
}

module.exports = { app, PORT, DATA_FILE, PRIORITIES };
