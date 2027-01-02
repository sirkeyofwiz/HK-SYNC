// Guest laundry: the pieces and services of the hotel's paper Laundry List.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, login, createStaff, MANAGER } from './helpers.js';
import { LAUNDRY_LIST, LIST_ITEMS } from '../laundryList.js';

let server;
let manager;
let lulu;
before(async () => {
  server = await startServer();
  manager = await login(server, MANAGER.email, MANAGER.password);
  lulu = await createStaff(server, manager, 'laundry', 'Lulu Laundry');
});
after(() => server?.stop());
const call = (method, path, body, token = lulu.token) => server.call(method, `/api/laundry${path}`, { token, body });
const log = (items, extra = {}) => call('POST', '/bags', { room: '1005', speed: 'standard', stage: 'received', collectedBy: 'Asha Juma', items, ...extra });
const JOGGING = 'Jogging suit (Ladies, laundry)';
const TIE = 'Tie (Gentlemen, pressing)';

test('the list has every line of the paper, each under its own name', () => {
  assert.deepEqual(LAUNDRY_LIST.map((part) => [part.section, part.items.length]), [['Ladies', 20], ['Gentlemen', 15], ['Children', 15], ['Other', 2]]);
  const options = LAUNDRY_LIST.flatMap((part) => part.items.flatMap((item) => Object.values(item.options)));
  assert.equal(LIST_ITEMS.size, options.length, 'no two lines share a name');
  // How many pieces per section have each service on the paper (the rest are N/A).
  const count = (section, service) => LAUNDRY_LIST.find((part) => part.section === section).items.filter((item) => item.options[service]).length;
  assert.deepEqual(['Ladies', 'Gentlemen', 'Children'].map((section) => ['laundry', 'dry_clean', 'pressing'].map((service) => count(section, service))), [[16, 12, 20], [11, 7, 15], [13, 7, 15]]);
});

test('the paper example: 1 ladies jogging suit, with the guest and the list number', async () => {
  const { status, body } = await log({ [JOGGING]: 1 }, { guestName: 'Test Guest', listNo: '4245' });
  assert.equal(status, 201);
  assert.equal(body.bag.service, 'laundry');
  assert.equal(body.bag.guestName, 'Test Guest');
  assert.equal(body.bag.listNo, '4245');
});

test('one bag can mix services, and pieces from the list can be declined and corrected', async () => {
  const { body: { bag } } = await log({ [JOGGING]: 2, [TIE]: 3 }, { speed: 'express' });
  assert.equal(bag.service, 'mixed');
  const declined = await call('POST', `/bags/${bag.id}/decline`, { items: { [TIE]: 1 }, reason: 'stain' });
  assert.equal(declined.body.bag.declinedPieces, 1);
  const fixed = await call('PATCH', `/bags/${bag.id}`, { items: { [TIE]: 3 }, guestName: 'Someone', listNo: '77' });
  assert.equal(fixed.body.bag.service, 'pressing');
  assert.equal(fixed.body.bag.listNo, '77');
});

test('a service marked N/A on the paper is refused; a piece not on the paper goes under Other', async () => {
  assert.equal((await log({ 'Suit (Ladies, laundry)': 1 })).status, 400);
  assert.equal((await log({ toString: 1 })).status, 400);
  const { body: { bag } } = await log({ 'Other item (laundry)': 2, [JOGGING]: 1 });
  assert.equal(bag.pieces, 3);
  assert.equal(bag.service, 'laundry');
});

test('a bag logged the old way still works and can get pieces from the list', async () => {
  assert.equal((await log({ Shirt: 2 })).status, 400, 'the old way needs a service');
  const { body: { bag } } = await log({ Shirt: 2 }, { service: 'wash_iron' });
  assert.equal(bag.service, 'wash_iron');
  const more = (await call('PATCH', `/bags/${bag.id}`, { items: { Shirt: 2, [JOGGING]: 1 } })).body.bag;
  assert.equal(more.service, 'mixed');
  assert.equal(more.pieces, 3);
});
