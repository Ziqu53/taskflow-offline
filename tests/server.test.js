const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "taskflow-test-"));
process.env.DATA_FILE = path.join(tempDir, "tasks.json");
const { app } = require("../server.js");

async function startServer(t) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test("REST CRUD + идемпотентные POST/DELETE + сохранение в data/tasks.json", async (t) => {
  const base = await startServer(t);
  assert.deepEqual(await (await fetch(`${base}/api/tasks`)).json(), []);
  const id = "8c26164a-95b8-4fe3-8248-10b4ec644f5a";
  const task = { id, title: "Проверить датчик на складе №3", priority: "high", done: false, updatedAt: "2026-12-16T17:30:00.000Z" };

  const created = await fetch(`${base}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(task) });
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), task);
  assert.ok(fs.existsSync(process.env.DATA_FILE));

  // Повторная доставка того же CREATE (например, ответ сервера потерялся) не создаёт дубль.
  const duplicate = await fetch(`${base}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...task, title: "Другое название не должно перезаписать" }) });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), task);
  const list = await (await fetch(`${base}/api/tasks`)).json();
  assert.equal(list.length, 1);
  assert.equal(list.filter((item) => item.id === id).length, 1);
  assert.equal(JSON.parse(fs.readFileSync(process.env.DATA_FILE, "utf8")).length, 1);

  const patched = await fetch(`${base}/api/tasks/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ done: true, title: "Проверено: датчик исправен", priority: "low", updatedAt: "2026-12-16T17:31:00.000Z" }) });
  assert.equal(patched.status, 200);
  assert.deepEqual(await patched.json(), { id, title: "Проверено: датчик исправен", priority: "low", done: true, updatedAt: "2026-12-16T17:31:00.000Z" });
  assert.equal((await fetch(`${base}/api/tasks/no-such-id`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ done: true }) })).status, 404);

  assert.equal((await fetch(`${base}/api/tasks/${id}`, { method: "DELETE" })).status, 204);
  assert.equal((await fetch(`${base}/api/tasks/${id}`, { method: "DELETE" })).status, 204, "повторный DELETE идемпотентен");
  assert.deepEqual(await (await fetch(`${base}/api/tasks`)).json(), []);
  assert.equal(JSON.parse(fs.readFileSync(process.env.DATA_FILE, "utf8")).length, 0);
});

test("валидация API: пустой id/title, неверный priority → 400; ошибки не сохраняются", async (t) => {
  const base = await startServer(t);
  const bad = [
    { title: "Без id" },
    { id: "x1", title: "   " },
    { id: "x2", title: "Ок", priority: "urgent" },
    { id: "x3", title: "Ок", updatedAt: "not-a-date" },
  ];
  for (const payload of bad) {
    const response = await fetch(`${base}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.ok((await response.json()).error);
  }
  assert.deepEqual(await (await fetch(`${base}/api/tasks`)).json(), []);
  assert.equal((await fetch(`${base}/api/unknown`)).status, 404);
});

test("клиентские модули: имя БД, версия 1, tasks/outbox и публичный API; SW не кэширует /api", () => {
  const pub = path.join(__dirname, "..", "public");
  const db = fs.readFileSync(path.join(pub, "db.js"), "utf8");
  assert.match(db, /DB_NAME = "offline-tracker-db"/);
  assert.match(db, /DB_VERSION = 1/);
  assert.match(db, /createObjectStore\("tasks", \{ keyPath: "id" \}\)/);
  assert.match(db, /createObjectStore\("outbox", \{ keyPath: "opId", autoIncrement: true \}\)/);
  for (const fn of ["getAllTasks", "putTask", "deleteTaskLocal", "replaceAllSyncedTasks", "enqueueOp", "getOutbox", "removeOp", "updateOp"]) {
    assert.match(db, new RegExp(`export async function ${fn}\\(`), fn);
  }
  const sync = fs.readFileSync(path.join(pub, "sync.js"), "utf8");
  assert.match(sync, /let isSyncing = false/);
  assert.match(sync, /export async function syncOutbox\(/);
  assert.match(sync, /if \(isSyncing\)/);
  assert.match(sync, /const op = queue\[0\]/);
  assert.match(sync, /method: "POST"/);
  assert.match(sync, /method: "PATCH"/);
  assert.match(sync, /method: "DELETE"/);
  assert.match(sync, /op\.retries = Number\(op\.retries \|\| 0\) \+ 1/);
  assert.match(sync, /op\.lastAttemptAt = new Date\(\)\.toISOString\(\)/);
  assert.match(sync, /await markTaskSyncedIfNoPendingOps\(op\.taskId, result\.data\)/);
  const sw = fs.readFileSync(path.join(pub, "sw.js"), "utf8");
  for (const file of ["/index.html", "/styles.css", "/app.js", "/db.js", "/sync.js"]) assert.ok(sw.includes(`"${file}"`), file);
  assert.match(sw, /url\.pathname\.startsWith\("\/api\/"\)\) return/);
  const html = fs.readFileSync(path.join(pub, "index.html"), "utf8");
  assert.match(html, /type="module" src="\/app\.js"/);
  assert.match(html, /id="queueCount"/);
  assert.match(html, /id="syncNowBtn"/);
  assert.match(html, /id="taskForm"/);
  assert.match(html, /id="taskList"/);
  assert.match(html, /id="syncLog"/);
});
