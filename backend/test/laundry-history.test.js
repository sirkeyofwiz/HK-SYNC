// Guest laundry history: bags logged in a period, with totals, also older than the live list's two weeks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { startServer, login, createStaff, newDataDir, MANAGER } from './helpers.js';

let server;
let manager;
let boss;
let supervisor;
let driver;
before(async () => {
  // The first start makes the tables; the bags are then put in as if logged weeks ago.
  const first = await startServer();
  const token = await login(first, MANAGER.email, MANAGER.password);
  boss = await createStaff(first, token, 'laundry_manager', 'Musa Boss');
  supervisor = await createStaff(first, token, 'supervisor', 'Sam Supervisor');
  driver = await createStaff(first, token, 'driver');
  const db = new Database(path.join(first.dataDir, 'bahari.sqlite'));
  const add = (number, createdAt, extra = {}) => { const id = `bag-${number}`; db.prepare('INSERT INTO laundry_bags (id, data) VALUES (?, ?)').run(id, JSON.stringify({ id, number, room: String(100 + number), service: 'wash_iron', speed: 'standard', items: { Shirt: 2 }, notes: '', status: 'returned', collectedBy: 'Asha', collectedAt: createdAt, createdAt, createdById: 'x', createdByName: 'Sam', history: [{ step: 'collected', at: createdAt, byName: 'Sam', hkName: 'Asha' }], receivedAt: createdAt, dueAt: '2026-03-12T09:00:00.000Z', returnedAt: '2026-03-12T08:00:00.000Z', ...extra })); };
  add(1, '2026-03-11T09:00:00.000Z');
  add(2, '2026-03-11T10:00:00.000Z', { speed: 'express', items: { Dress: 1 }, returnedAt: '2026-03-12T09:30:00.000Z' });
  add(3, '2026-03-11T11:00:00.000Z', { voided: true });
  add(4, '2026-03-31T21:30:00.000Z'); // 00:30 on 1 April at the hotel
  add(5, '2026-03-11T12:00:00.000Z', { status: 'washing', returnedAt: undefined });
  add(6, '2026-02-10T09:00:00.000Z', { status: 'out', returnedAt: undefined, handedOutAt: '2026-02-10T10:00:00.000Z', deliveredBy: 'Asha' });
  db.close();
  const copy = newDataDir();
  fs.cpSync(first.dataDir, copy, { recursive: true });
  await first.stop();
  server = await startServer({}, { dataDir: copy });
  manager = await login(server, MANAGER.email, MANAGER.password);
});
after(() => server?.stop());
const history = (query, token = manager) => server.call('GET', `/api/laundry/history${query}`, { token });

test('a month shows its bags newest first, with totals, without deleted ones', async () => {
  const { body } = await history('?from=2026-03-01&to=2026-03-31');
  assert.deepEqual(body.bags.map((bag) => [bag.number, bag.result]), [[5, 'overdue'], [2, 'late'], [1, 'on_time']]);
  assert.deepEqual(body.totals, { bags: 3, pieces: 5, express: 1, standard: 2, onTime: 1, late: 1, open: 1, declinedBags: 0, declinedPieces: 0 });
  const live = (await server.call('GET', '/api/laundry', { token: manager })).body.bags.map((bag) => bag.number);
  assert.deepEqual(live, [5, 6], 'the live list still shows only open and recent bags');
});

test('days follow the hotel clock, and an open end means no limit', async () => {
  assert.deepEqual((await history('?from=2026-04-01&to=2026-04-30')).body.bags.map((bag) => bag.number), [4]);
  assert.equal((await history('')).body.totals.bags, 5);
  assert.equal((await history('?from=2026-03-12&to=')).body.totals.bags, 1);
  assert.equal((await history('?from=2026-05-01&to=2026-05-31')).body.totals.bags, 0);
});

test('everyone on Guest laundry can look; only managers and the laundry manager get the Excel button', async () => {
  assert.equal((await history('')).body.canExport, true);
  assert.equal((await history('', boss.token)).body.canExport, true);
  const asSupervisor = await history('', supervisor.token);
  assert.equal(asSupervisor.status, 200);
  assert.equal(asSupervisor.body.canExport, false);
  assert.equal((await history('', driver.token)).status, 403);
});

test('a bag that was already with a housekeeper is still finished with Returned; older bags keep their label', async () => {
  const waiting = (await server.call('GET', '/api/laundry', { token: manager })).body.bags.find((bag) => bag.number === 6);
  assert.equal(waiting.statusLabel, 'With housekeeper for delivery');
  const { status, body } = await server.call('POST', '/api/laundry/bags/bag-6/step', { token: supervisor.token, body: { to: 'returned' } });
  assert.equal(status, 200);
  assert.equal(body.bag.statusLabel, 'Returned to guest');
  assert.equal(body.bag.history.at(-1).step, 'returned');
  assert.equal((await history('?from=2026-03-11&to=2026-03-11')).body.bags.find((bag) => bag.number === 1).statusLabel, 'Returned to guest');
});

test('wrong dates are refused', async () => {
  for (const query of ['?from=March', '?to=2026-13-45', '?from=a&from=b']) assert.equal((await history(query)).status, 400, query);
});
