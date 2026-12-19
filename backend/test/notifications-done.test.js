// The bell keeps only what still needs a look: an alert leaves once it is opened, or once its task is finished or deleted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, login, createStaff, newDataDir, MANAGER } from './helpers.js';

let server;
let manager;
let assistant;
let supervisor;
before(async () => {
  server = await startServer();
  manager = await login(server, MANAGER.email, MANAGER.password);
  assistant = await createStaff(server, manager, 'assistant_manager', 'Deo Assistant');
  supervisor = await createStaff(server, manager, 'supervisor', 'Sam Supervisor');
});
after(() => server?.stop());

const bell = async (token, from = server) => (await from.call('GET', '/api/notifications', { token })).body;
const about = async (token, task, from = server) => (await bell(token, from)).notifications.filter((alert) => alert.link?.id === task.id);
const newTask = async (title) => (await server.call('POST', '/api/tasks', { token: assistant.token, body: { title, location: 'Room 214', assignedTo: supervisor.user.id } })).body.task;
const setStatus = (task, status, token = supervisor.token) => server.call('PATCH', `/api/tasks/${task.id}/status`, { token, body: { status } });

test('an opened alert leaves the list; the others stay', async () => {
  const first = await newTask('First job');
  const second = await newTask('Second job');
  const [alert] = await about(supervisor.token, first);
  await server.call('POST', '/api/notifications/read', { token: supervisor.token, body: { ids: [alert.id] } });
  assert.equal((await about(supervisor.token, first)).length, 0);
  assert.equal((await about(supervisor.token, second)).length, 1);
  const { notifications, unread } = await bell(supervisor.token);
  assert.equal(unread, notifications.length, 'the number on the bell is the length of the list');
});

test('a finished task leaves every bell, whoever finished it; the news and notes about it stay', async () => {
  const task = await newTask('Fix the tap');
  const other = await newTask('Other job');
  await setStatus(task, 'in_progress');
  assert.deepEqual((await about(assistant.token, task)).map((alert) => alert.title), ['Sam Supervisor started']);
  const note = await server.call('POST', '/api/notes', { token: supervisor.token, body: { kind: 'task', id: task.id, text: 'Needs a new washer' } });
  assert.ok(note.status < 300, JSON.stringify(note.body));
  await setStatus(task, 'completed', manager);
  assert.deepEqual((await about(supervisor.token, task)).map((alert) => alert.title), ['Task marked completed'], '"New task" is gone');
  const titles = (await about(assistant.token, task)).map((alert) => alert.title);
  assert.ok(!titles.includes('Sam Supervisor started'));
  assert.ok(titles.some((title) => /completed a task/.test(title)));
  assert.ok(titles.includes('Note from Sam Supervisor'), 'an unread note is not lost');
  assert.equal((await about(supervisor.token, other)).length, 1, 'other tasks are untouched');
  // Completing it again must not remove the news that it was completed.
  await setStatus(task, 'completed', manager);
  assert.ok((await about(assistant.token, task)).some((alert) => /completed a task/.test(alert.title)));
});

test('a deleted task leaves the bell too; only "Task cancelled" is left', async () => {
  const task = await newTask('Not needed');
  await server.call('DELETE', `/api/tasks/${task.id}`, { token: manager });
  assert.equal((await about(supervisor.token, task)).length, 0);
  assert.ok((await bell(supervisor.token)).notifications.some((alert) => alert.title === 'Task cancelled' && /Not needed/.test(alert.body)));
});

test('old alerts of tasks finished before this rule are tidied when the server starts', async () => {
  const done = await newTask('Finished long ago');
  const open = await newTask('Still open');
  const newBag = async (room) => (await server.call('POST', '/api/laundry/bags', { token: manager, body: { room, service: 'wash_iron', speed: 'standard', collectedBy: 'Asha Juma', items: { Shirt: 1 } } })).body.bag;
  const [moved, deleted, waiting] = [await newBag('801'), await newBag('802'), await newBag('803')];
  await new Promise((resolve) => setTimeout(resolve, 20));
  await setStatus(done, 'completed');
  await server.call('POST', `/api/laundry/bags/${moved.id}/step`, { token: manager, body: { to: 'received' } });
  await server.call('DELETE', `/api/laundry/bags/${deleted.id}`, { token: manager });
  const copy = newDataDir();
  const live = new Database(path.join(server.dataDir, 'bahari.sqlite'));
  live.pragma('wal_checkpoint(TRUNCATE)');
  live.close();
  fs.cpSync(server.dataDir, copy, { recursive: true });
  // As the old version left it: "New task" never cleared.
  const db = new Database(path.join(copy, 'bahari.sqlite'));
  const rows = db.prepare('SELECT id, data FROM notifications').all().map((entry) => ({ id: entry.id, data: JSON.parse(entry.data) })).filter((entry) => entry.data.userId === supervisor.user.id && [done.id, moved.id, deleted.id].includes(entry.data.link?.id) && entry.data.readAt);
  assert.equal(rows.length, 3);
  for (const row of rows) db.prepare('UPDATE notifications SET data = ? WHERE id = ?').run(JSON.stringify({ ...row.data, readAt: null }), row.id);
  db.close();
  const restarted = await startServer({}, { dataDir: copy });
  try {
    assert.equal((await about(supervisor.token, done, restarted)).length, 0);
    assert.equal((await about(supervisor.token, open, restarted)).length, 1);
    assert.deepEqual((await about(assistant.token, done, restarted)).map((alert) => alert.title), ['Sam Supervisor completed']);
    assert.deepEqual((await about(supervisor.token, moved, restarted)).map((alert) => alert.title.split(' · ')[0]), ['Standard bag received'], 'only the latest step');
    assert.equal((await about(supervisor.token, deleted, restarted)).length, 0);
    assert.equal((await about(supervisor.token, waiting, restarted)).length, 1, 'a bag that has not moved keeps its alert');
  } finally { await restarted.stop(); }
});
