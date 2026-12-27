// Guest laundry: pieces the laundry declines, and correcting a laundry shift handover after it was sent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, createStaff, MANAGER } from './helpers.js';

let server;
let manager;
let lulu;
let neema;
let juma;
let supervisor;
before(async () => {
  server = await startServer();
  manager = await login(server, MANAGER.email, MANAGER.password);
  lulu = await createStaff(server, manager, 'laundry', 'Lulu Laundry');
  neema = await createStaff(server, manager, 'laundry', 'Neema Laundry');
  juma = await createStaff(server, manager, 'laundry', 'Juma Laundry');
  supervisor = await createStaff(server, manager, 'supervisor', 'Sam Supervisor');
});
after(() => server?.stop());

const call = (method, path, who, body) => server.call(method, `/api/laundry${path}`, { token: who.token || who, body });
const newBag = async (extra = {}) => (await call('POST', '/bags', supervisor, { room: '214', service: 'wash_iron', speed: 'standard', stage: 'received', collectedBy: 'Asha Juma', items: { Shirt: 2, Suit: 1 }, ...extra })).body.bag;
const decline = (bag, body, who = lulu) => call('POST', `/bags/${bag.id}/decline`, who, { items: { Suit: 1 }, reason: 'stain', ...body });
const alerts = async (who) => (await server.call('GET', '/api/notifications', { token: who.token || who })).body.notifications;

test('some pieces are declined: the rest is washed, and everyone is told why', async () => {
  const bag = await newBag();
  const { status, body } = await decline(bag, { note: 'red wine' });
  assert.equal(status, 201);
  assert.equal(body.bag.status, 'received');
  assert.equal(body.bag.pieces, 3);
  assert.equal(body.bag.declinedPieces, 1);
  assert.equal(body.bag.allDeclined, false);
  assert.equal(body.bag.history.at(-1).note, '1 Suit: Stain will not come out (red wine)');
  const told = (await alerts(supervisor)).filter((entry) => entry.link?.id === bag.id);
  assert.equal(told.length, 1);
  assert.match(told[0].title, /declined some pieces/);
  assert.match(told[0].body, /red wine/);
  assert.equal((await call('POST', `/bags/${bag.id}/step`, lulu, { to: 'washing' })).status, 200);
});

test('a decline needs pieces that are in the bag, and a reason', async () => {
  const bag = await newBag();
  assert.equal((await decline(bag, { items: {} })).status, 400);
  assert.equal((await decline(bag, { items: { Suit: 2 } })).status, 400);
  assert.equal((await decline(bag, { items: { Dress: 1 } })).status, 400);
  assert.equal((await decline(bag, { reason: 'toString' })).status, 400);
  assert.equal((await decline(bag, { reason: 'other' })).status, 400, 'Other needs a note');
  assert.equal((await decline(bag, {})).status, 201);
  assert.equal((await decline(bag, {})).status, 400, 'the suit is already declined');
  assert.equal((await call('PATCH', `/bags/${bag.id}`, lulu, { items: { Shirt: 2 } })).status, 400, 'cannot count fewer than declined');
});

test('a whole bag declined on arrival goes back unwashed, and is not counted as on time', async () => {
  const before = (await call('GET', '/history', manager)).body.totals;
  const bag = await newBag({ stage: 'collected' });
  const { body } = await decline(bag, { items: { Shirt: 2, Suit: 1 }, reason: 'damaged' });
  assert.ok(body.bag.receivedAt);
  assert.equal(body.bag.status, 'ready');
  assert.equal(body.bag.statusLabel, 'Declined, to go back to the room');
  const sent = await call('POST', `/bags/${bag.id}/step`, lulu, { to: 'sent', hkName: 'Asha' });
  assert.equal(sent.body.bag.statusLabel, 'Sent back unwashed');
  assert.equal((await decline(bag, {})).status, 409);
  assert.equal((await call('DELETE', `/bags/${bag.id}/decline/${body.bag.declined[0].id}`, lulu)).status, 409);
  const { bags, totals } = (await call('GET', '/history', manager)).body;
  assert.equal(bags.find((row) => row.id === bag.id).result, 'declined');
  assert.equal(totals.onTime, before.onTime);
  assert.equal(totals.declinedBags, before.declinedBags + 1);
  assert.equal(totals.declinedPieces, before.declinedPieces + 3);
});

test('a decline can be cancelled by who made it or a manager, and the bag goes back to its step', async () => {
  const bag = await newBag();
  await call('POST', `/bags/${bag.id}/step`, lulu, { to: 'washing' });
  const { body } = await decline(bag, { items: { Shirt: 2, Suit: 1 } });
  const path = `/bags/${bag.id}/decline/${body.bag.declined[0].id}`;
  assert.equal((await call('DELETE', path, neema)).status, 403);
  const undone = await call('DELETE', path, lulu);
  assert.equal(undone.body.bag.status, 'washing');
  assert.equal(undone.body.bag.declinedPieces, 0);
  assert.equal((await call('DELETE', path, manager)).status, 404);
  // One more piece found after everything was declined: there is something to wash again.
  await decline(bag, { items: { Shirt: 2, Suit: 1 } });
  assert.equal((await call('PATCH', `/bags/${bag.id}`, lulu, { items: { Shirt: 3, Suit: 1 } })).body.bag.status, 'washing');
});

test('a sent handover can be corrected by the sender or a manager; the right person is told', async () => {
  const bag = await newBag();
  const row = (await call('POST', '/handovers', lulu, { shift: 'morning', toId: neema.user.id, notes: 'Iron 2 is broken' })).body.handover;
  const patch = (who, body) => call('PATCH', `/handovers/${row.id}`, who, body);
  const told = async (who) => (await alerts(who)).filter((entry) => entry.link?.handoverId === row.id).map((entry) => entry.title);
  assert.deepEqual(await told(neema), ['Laundry handover for you']);
  assert.equal((await patch(neema, { notes: 'x' })).status, 403);
  assert.equal((await patch(supervisor, { notes: 'x' })).status, 403);
  assert.equal((await patch(lulu, { shift: 'toString' })).status, 400);
  assert.equal((await patch(lulu, { toId: lulu.user.id })).status, 400);
  assert.equal((await patch(lulu, { toId: supervisor.user.id })).status, 400);
  assert.ok(!(await patch(lulu, { shift: 'morning', notes: 'Iron 2 is broken' })).body.handover.editedAt, 'nothing changed');

  const edited = (await patch(lulu, { notes: 'Iron 1 is broken' })).body.handover;
  assert.equal(edited.notes, 'Iron 1 is broken');
  assert.equal(edited.editedByName, 'Lulu Laundry');
  assert.deepEqual(edited.bags, row.bags);
  assert.ok(edited.bags.some((entry) => entry.id === bag.id));
  assert.deepEqual(await told(neema), ['Laundry handover changed']);

  assert.equal((await patch(manager, { toId: juma.user.id, shift: 'afternoon' })).body.handover.toName, 'Juma Laundry');
  assert.deepEqual(await told(neema), []);
  assert.deepEqual(await told(juma), ['Laundry handover for you']);
});
