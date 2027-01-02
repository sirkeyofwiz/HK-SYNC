// Guest laundry: every guest bag from the room to the laundry and back, with who handled it and when.
//
// A bag moves through these steps, each saved with the time and the person:
//   collected  a housekeeper picked it up from the room (their name is typed; housekeepers have no login)
//   received   a laundry staff member took it in at the laundry. The promise starts here: Express is due back in
//              4 hours, Standard in 24 hours.
//   washing    being washed / ironed
//   ready      finished, waiting for a housekeeper
//   returned   finished: a laundry staff member gave it to a housekeeper (named) to take to the room. Reminders stop.
// Until 2026-12-19 the end was two steps, "out" (handed to a housekeeper) and "returned" (back in the room). The user joined
// them because the second was easily forgotten. Bags finished in one step have `sentToRoom` and a "sent" line in their
// history; a bag that was already "out" is still finished with "returned", and older bags keep both lines.
// A bag can be logged straight at the laundry (received) when nobody logged the collection.
//
// Reminders (user's choice, 2026-11-11): from received until returned, laundry staff and supervisors are reminded every
// 10 minutes for Express and every hour for Standard. Express rings even in quiet hours; Standard waits for them to end.
// Managers get one alert when a bag goes past its due time.
//
// Step alerts (user's choice, 2026-11-17): a new bag and every step after it (received, washing, ready, with the
// housekeeper, returned) alert everyone on Guest laundry — laundry staff, supervisors, managers and assistant managers —
// except the person who did it. On a phone each bag's alerts replace each other, so only its latest step shows.
//
// Declined pieces (user's choice, 2026-12-27): the laundry can refuse some pieces or the whole bag, with a reason. They stay
// counted in `items` and are listed in `declined`; they travel back with the bag. When nothing is left to wash the bag goes
// straight to "ready" (labelled as declined) and is finished as usual, by giving it to a housekeeper.
//
// Laundry staff also hand over between shifts (morning → afternoon): the open bags at that moment are kept with the note.
// The sender and managers can correct the shift, the receiver and the notes afterwards; the kept bags never change.
//
// Pieces come from the hotel's paper Laundry List (laundryList.js): who it is for, the piece and the service.
// Bags from before 2027 have plain pieces ("Shirt") and one service for the whole bag.
import { randomUUID } from 'node:crypto';
import { LAUNDRY_LIST, LIST_ITEMS, LIST_SERVICES } from './laundryList.js';

export const LAUNDRY_ITEMS = ['Shirt', 'T-shirt', 'Trousers', 'Shorts', 'Dress', 'Skirt', 'Jacket', 'Suit', 'Sweater', 'Underwear', 'Socks', 'Pyjamas', 'Swimwear', 'Other'];
export const LAUNDRY_SERVICES = { wash_iron: 'Wash & iron', wash_fold: 'Wash & fold', iron: 'Iron only', dry_clean: 'Dry cleaning', laundry: 'Laundry', pressing: 'Pressing', mixed: 'Mixed services' };
export const LAUNDRY_SPEEDS = { standard: 'Standard', express: 'Express' };
export const LAUNDRY_STEPS = ['collected', 'received', 'washing', 'ready', 'out', 'returned'];
const AT_LAUNDRY = ['received', 'washing', 'ready'];
export const STEP_LABELS = { collected: 'Collected from room', received: 'Received at laundry', washing: 'Washing', ready: 'Ready', out: 'With housekeeper for delivery', returned: 'Returned to guest', sent: 'Sent to room with housekeeper', declined: 'Declined by laundry', undeclined: 'Decline cancelled' };
export const DECLINE_REASONS = { damaged: 'Already damaged', stain: 'Stain will not come out', colour: 'Colour may run', delicate: 'Fabric too delicate', shrink: 'May shrink', no_service: 'We cannot do this cleaning', other: 'Other reason' };
const DUE_HOURS = { express: 4, standard: 24 };
// Who may open Guest laundry and log steps. Managers, and the laundry manager (who sees only Guest laundry and Messages),
// also delete bags, fix a returned one and are told when a bag is overdue.
export const LAUNDRY_ROLES = ['laundry', 'laundry_manager', 'supervisor', 'manager', 'assistant_manager'];
const MANAGER_ROLES = ['manager', 'assistant_manager', 'laundry_manager'];
const REMIND_ROLES = ['laundry', 'supervisor'];
const SHIFTS = { morning: 'Morning → afternoon', afternoon: 'Afternoon → night', night: 'Night → morning' };
const HISTORY_DAYS = 14;
const MAX_PIECES = 200;

const clean = (value, max = 80) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const pieces = (items) => Object.values(items || {}).reduce((sum, count) => sum + count, 0);
const itemText = (items) => Object.entries(items).map(([name, count]) => `${count} ${name}`).join(', ');
// Pieces declined so far, per item.
const declinedItems = (bag) => { const sum = {}; for (const row of bag.declined || []) for (const [name, count] of Object.entries(row.items)) sum[name] = (sum[name] || 0) + count; return sum; };
const allDeclined = (bag) => Boolean(bag.declined?.length) && pieces(declinedItems(bag)) >= pieces(bag.items);
// The bag's service follows its pieces.
function setService(bag) {
  const kinds = [...new Set(Object.keys(bag.items).map((name) => LIST_ITEMS.get(name) || 'old'))];
  if (kinds.length > 1) bag.service = 'mixed'; else if (kinds[0] !== 'old') bag.service = kinds[0];
}
const isOpen = (bag) => !bag.voided && bag.status !== 'returned';
// "At the laundry" for reminders: received and not yet back with the guest.
const remindable = (bag) => isOpen(bag) && bag.receivedAt;

export function registerLaundry(app, { database, authMiddleware, users, findUser, notify, clearNotifications, quiet, broadcast, now = () => Date.now(), reminderMs = {}, checkMs = 60 * 1000 }) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS laundry_bags (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS laundry_handovers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
  const load = (table) => new Map(database.prepare(`SELECT data FROM ${table}`).all().map((row) => JSON.parse(row.data)).map((row) => [row.id, row]));
  const bags = load('laundry_bags');
  const handovers = load('laundry_handovers');
  const save = (table, row) => database.prepare(`INSERT OR REPLACE INTO ${table} (id, data) VALUES (?, ?)`).run(row.id, JSON.stringify(row));
  const saveBag = (bag) => { save('laundry_bags', bag); broadcast(); };
  const remindEvery = { express: reminderMs.express ?? 10 * 60 * 1000, standard: reminderMs.standard ?? 60 * 60 * 1000 };

  const access = (req, res, next) => {
    const user = findUser(req.user.id);
    if (!user || user.active === false || !LAUNDRY_ROLES.includes(user.role)) return res.status(403).json({ message: 'Only laundry staff, supervisors and managers can open Guest laundry.' });
    req.laundryUser = user;
    next();
  };
  const iso = () => new Date(now()).toISOString();
  const nextNumber = () => {
    const highest = [...bags.values()].reduce((max, bag) => Math.max(max, Number(bag.number) || 0), 0);
    return highest + 1;
  };
  const stepLabel = (bag) => (allDeclined(bag) && bag.status === 'ready' ? 'Declined, to go back to the room' : allDeclined(bag) && bag.status === 'returned' ? 'Sent back unwashed' : STEP_LABELS[bag.sentToRoom ? 'sent' : bag.status]);
  const shape = (bag) => ({ ...bag, statusLabel: stepLabel(bag), pieces: pieces(bag.items), declinedPieces: pieces(declinedItems(bag)), allDeclined: allDeclined(bag), overdue: Boolean(isOpen(bag) && bag.dueAt && Date.parse(bag.dueAt) < now()) });

  // Items: { Shirt: 2, ... } with whole numbers only; at least one piece.
  function readItems(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Count the items in the bag.' };
    const items = {};
    for (const [name, value] of Object.entries(raw)) {
      if (!LIST_ITEMS.has(name) && !LAUNDRY_ITEMS.includes(name)) return { error: `Unknown item: ${clean(name, 30)}.` };
      const count = Number(value);
      if (!Number.isInteger(count) || count < 0 || count > MAX_PIECES) return { error: `${name}: enter a whole number from 0 to ${MAX_PIECES}.` };
      if (count) items[name] = count;
    }
    if (!pieces(items)) return { error: 'Count at least one item in the bag.' };
    return { items };
  }

  const recipients = () => users().filter((user) => user.active !== false && REMIND_ROLES.includes(user.role));
  const managers = () => users().filter((user) => user.active !== false && MANAGER_ROLES.includes(user.role));
  // Everyone on Guest laundry: told about new bags and every step.
  const everyone = () => users().filter((user) => user.active !== false && LAUNDRY_ROLES.includes(user.role));
  const OVERDUE_TITLE = 'Laundry overdue';
  const STEP_TITLES = { received: 'received', washing: 'washing', ready: 'ready', returned: 'returned' };
  const bagTitle = (bag) => `Room ${bag.room} · bag ${bag.number}`;
  const link = (bag) => ({ page: 'laundry', id: bag.id });
  const isReminder = (bag) => (notification) => notification.type === 'laundry_reminder' && notification.link?.id === bag.id;
  const clearReminders = (bag) => { for (const user of recipients()) clearNotifications(user.id, isReminder(bag)); };

  // Only a bag's latest step stays in the bell. "Overdue" stays until the bag is back with the guest (or deleted).
  const clearSteps = (bag, finished) => { for (const user of everyone()) clearNotifications(user.id, (entry) => entry.type === 'laundry' && entry.link?.id === bag.id && (finished || !entry.title.startsWith(OVERDUE_TITLE))); };

  // A bag with nothing left to wash waits for a housekeeper; if that changes (undo, corrected counts) it goes back to its step.
  function settleDeclined(bag) {
    if (!isOpen(bag) || bag.status === 'out') return;
    if (allDeclined(bag)) { if (!bag.statusBeforeDecline) { bag.statusBeforeDecline = bag.status; bag.status = 'ready'; } }
    else if (bag.statusBeforeDecline) { bag.status = bag.statusBeforeDecline; delete bag.statusBeforeDecline; }
  }

  function receive(bag, user, at) {
    bag.receivedAt = at;
    bag.receivedById = user.id;
    bag.receivedByName = user.name;
    bag.dueAt = new Date(Date.parse(at) + DUE_HOURS[bag.speed] * 60 * 60 * 1000).toISOString();
    bag.remindedAt = at;
  }

  app.get('/api/laundry', authMiddleware, access, (req, res) => {
    const since = now() - HISTORY_DAYS * 24 * 60 * 60 * 1000;
    const list = [...bags.values()].filter((bag) => !bag.voided && (isOpen(bag) || Date.parse(bag.returnedAt || bag.createdAt) >= since))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(shape);
    const recent = [...handovers.values()].filter((row) => Date.parse(row.createdAt) >= since).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30);
    return res.json({
      bags: list, handovers: recent,
      staff: users().filter((user) => user.active !== false && user.role === 'laundry').map((user) => ({ id: user.id, name: user.name })),
      rules: { list: LAUNDRY_LIST, listServices: LIST_SERVICES, services: LAUNDRY_SERVICES, speeds: LAUNDRY_SPEEDS, steps: STEP_LABELS, declineReasons: DECLINE_REASONS, dueHours: DUE_HOURS, shifts: SHIFTS, remindMinutes: { express: remindEvery.express / 60000, standard: remindEvery.standard / 60000 } },
      canDelete: MANAGER_ROLES.includes(req.laundryUser.role)
    });
  });

  // Every bag logged in a period (hotel days, newest first); an empty from or to leaves that end open. Deleted bags are left out.
  const hotelDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TIMEZONE || 'Africa/Dar_es_Salaam', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  const resultOf = (bag) => (bag.status === 'returned' ? (allDeclined(bag) ? 'declined' : bag.dueAt && Date.parse(bag.returnedAt) > Date.parse(bag.dueAt) ? 'late' : 'on_time') : bag.dueAt && Date.parse(bag.dueAt) < now() ? 'overdue' : 'open');
  app.get('/api/laundry/history', authMiddleware, access, (req, res) => {
    const { from = '', to = '' } = req.query;
    for (const day of [from, to]) if (typeof day !== 'string' || (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))))) return res.status(400).json({ message: 'Choose valid dates.' });
    const list = [...bags.values()].filter((bag) => { if (bag.voided) return false; const day = hotelDay(bag.createdAt); return (!from || day >= from) && (!to || day <= to); })
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.number - a.number).map((bag) => ({ ...shape(bag), result: resultOf(bag) }));
    const count = (matches) => list.filter(matches).length;
    return res.json({
      bags: list,
      totals: { bags: list.length, pieces: list.reduce((sum, bag) => sum + bag.pieces, 0), express: count((bag) => bag.speed === 'express'), standard: count((bag) => bag.speed !== 'express'), onTime: count((bag) => bag.result === 'on_time'), late: count((bag) => bag.result === 'late'), open: count((bag) => bag.status !== 'returned'), declinedBags: count((bag) => bag.declinedPieces > 0), declinedPieces: list.reduce((sum, bag) => sum + bag.declinedPieces, 0) },
      canExport: MANAGER_ROLES.includes(req.laundryUser.role)
    });
  });

  // The number on Guest laundry in the menu: bags physically at the laundry (received, washing or ready).
  app.get('/api/laundry/count', authMiddleware, access, (req, res) => res.json({ atLaundry: [...bags.values()].filter((bag) => !bag.voided && AT_LAUNDRY.includes(bag.status)).length }));

  app.post('/api/laundry/bags', authMiddleware, access, (req, res) => {
    const body = req.body || {};
    const room = clean(body.room, 12);
    if (!room) return res.status(400).json({ message: 'Enter the room number.' });
    if (!LAUNDRY_SPEEDS[body.speed]) return res.status(400).json({ message: 'Choose Standard or Express.' });
    const stage = body.stage === 'received' ? 'received' : 'collected';
    const collectedBy = clean(body.collectedBy);
    if (!collectedBy) return res.status(400).json({ message: 'Enter the housekeeper who brought the bag from the room.' });
    const { items, error } = readItems(body.items);
    if (error) return res.status(400).json({ message: error });
    // Only a page opened before the list came still sends one service for plain pieces.
    if (Object.keys(items).some((name) => !LIST_ITEMS.has(name)) && !LAUNDRY_SERVICES[body.service]) return res.status(400).json({ message: 'Choose the service the guest asked for.' });
    const at = iso();
    const user = req.laundryUser;
    const bag = {
      id: randomUUID(), number: nextNumber(), room, guestName: clean(body.guestName), listNo: clean(body.listNo, 20), service: body.service, speed: body.speed, items, notes: clean(body.notes, 300),
      status: stage, collectedBy, collectedAt: at, createdAt: at, createdById: user.id, createdByName: user.name,
      history: [{ step: 'collected', at, byId: user.id, byName: user.name, hkName: collectedBy }]
    };
    setService(bag);
    if (stage === 'received') {
      if (user.role !== 'laundry' && !MANAGER_ROLES.includes(user.role) && user.role !== 'supervisor') return res.status(403).json({ message: 'Not allowed.' });
      receive(bag, user, at);
      bag.history.push({ step: 'received', at, byId: user.id, byName: user.name });
    }
    bags.set(bag.id, bag);
    saveBag(bag);
    const kind = bag.speed === 'express' ? 'Express' : 'Standard';
    for (const person of everyone()) {
      notify(person.id, { type: 'laundry', fromUserId: user.id, urgent: bag.speed === 'express', title: stage === 'received' ? `New ${kind} bag at the laundry` : `${kind} bag on its way to the laundry`, body: `${bagTitle(bag)} · ${pieces(items)} pieces · ${LAUNDRY_SERVICES[bag.service]} · from ${collectedBy}${bag.dueAt ? ` · due back ${dueText(bag.dueAt)}` : ''}`, link: link(bag) });
    }
    return res.status(201).json({ bag: shape(bag) });
  });

  // Move a bag one step on (or log a later step directly, e.g. Ready straight from Received).
  app.post('/api/laundry/bags/:id/step', authMiddleware, access, (req, res) => {
    const bag = bags.get(req.params.id);
    if (!bag || bag.voided) return res.status(404).json({ message: 'That bag was not found.' });
    // Giving the bag to a housekeeper finishes it. 'out' and 'returned' mean the same when they come from a page opened before
    // the two steps were joined; only a bag already out is finished with a plain 'returned'.
    const sending = bag.status !== 'out' && ['sent', 'out', 'returned'].includes(req.body?.to);
    const to = sending ? 'returned' : req.body?.to;
    const from = LAUNDRY_STEPS.indexOf(bag.status);
    const target = LAUNDRY_STEPS.indexOf(to);
    if (target <= 0) return res.status(400).json({ message: 'Choose the next step.' });
    if (target <= from) return res.status(409).json({ message: `This bag is already ${stepLabel(bag).toLowerCase()}.` });
    const user = req.laundryUser;
    const at = iso();
    const hkName = clean(req.body?.hkName);
    if (sending && !hkName) return res.status(400).json({ message: 'Enter the housekeeper taking the bag to the room.' });
    if (!bag.receivedAt) { receive(bag, user, at); if (to !== 'received') bag.history.push({ step: 'received', at, byId: user.id, byName: user.name }); }
    if (sending) {
      bag.sentToRoom = true;
      bag.handedOutAt = at; bag.handedOutById = user.id; bag.handedOutByName = user.name; bag.deliveredBy = hkName;
    }
    if (to === 'returned') { bag.returnedAt = at; bag.returnedById = user.id; bag.returnedByName = user.name; clearReminders(bag); }
    bag.status = to;
    bag.history.push({ step: sending ? 'sent' : to, at, byId: user.id, byName: user.name, ...(sending ? { hkName } : {}), ...(clean(req.body?.note, 200) ? { note: clean(req.body.note, 200) } : {}) });
    saveBag(bag);
    clearSteps(bag, to === 'returned');
    // Every step tells everyone on Guest laundry (not the person who did it).
    const express = bag.speed === 'express';
    const due = to === 'returned' ? '' : ` · due back ${dueText(bag.dueAt)}`;
    const detail = { received: `received at the laundry by ${user.name}`, washing: `being washed (${user.name})`, ready: 'ready at the laundry, send a housekeeper to take it to the room', returned: sending ? `given by ${user.name} to ${bag.deliveredBy} to take to the room` : `back in the guest's room (${user.name})` }[to];
    for (const person of everyone()) {
      notify(person.id, { type: 'laundry', fromUserId: user.id, urgent: express, title: `${express ? 'Express' : 'Standard'} bag ${sending ? 'sent to the room' : STEP_TITLES[to]} · ${bagTitle(bag)}`, body: `${pieces(bag.items)} pieces · ${detail}${due}`, link: link(bag) });
    }
    return res.json({ bag: shape(bag) });
  });

  // Fix a mistake (room, counts, service, Standard/Express, housekeeper, notes) while the bag is still open;
  // managers can also fix a bag that is already back with the guest. Everything is checked before anything changes.
  app.patch('/api/laundry/bags/:id', authMiddleware, access, (req, res) => {
    const bag = bags.get(req.params.id);
    if (!bag || bag.voided) return res.status(404).json({ message: 'That bag was not found.' });
    if (!isOpen(bag) && !MANAGER_ROLES.includes(req.laundryUser.role)) return res.status(409).json({ message: 'This bag is already sent back to the guest.' });
    const body = req.body || {};
    const change = {};
    if ('room' in body) { change.room = clean(body.room, 12); if (!change.room) return res.status(400).json({ message: 'Enter the room number.' }); }
    if ('service' in body) { if (!LAUNDRY_SERVICES[body.service]) return res.status(400).json({ message: 'Choose the service.' }); change.service = body.service; }
    if ('speed' in body) { if (!LAUNDRY_SPEEDS[body.speed]) return res.status(400).json({ message: 'Choose Standard or Express.' }); change.speed = body.speed; }
    if ('collectedBy' in body) { change.collectedBy = clean(body.collectedBy); if (!change.collectedBy) return res.status(400).json({ message: 'Enter the housekeeper who brought the bag from the room.' }); }
    if ('items' in body) { const { items, error } = readItems(body.items); if (error) return res.status(400).json({ message: error }); change.items = items; }
    if ('notes' in body) change.notes = clean(body.notes, 300);
    if ('guestName' in body) change.guestName = clean(body.guestName);
    if ('listNo' in body) change.listNo = clean(body.listNo, 20);
    if (change.items && Object.entries(declinedItems(bag)).some(([name, count]) => (change.items[name] || 0) < count)) return res.status(400).json({ message: `The laundry declined ${itemText(declinedItems(bag))}. Cancel the decline before counting fewer.` });
    Object.assign(bag, change);
    if (change.items || change.service) setService(bag);
    if (change.items) settleDeclined(bag);
    // Standard ↔ Express moves the due time (counted from when the laundry received it).
    if (change.speed && bag.receivedAt) {
      bag.dueAt = new Date(Date.parse(bag.receivedAt) + DUE_HOURS[bag.speed] * 60 * 60 * 1000).toISOString();
      if (Date.parse(bag.dueAt) > now()) delete bag.overdueAlertedAt;
    }
    if (change.collectedBy) { const first = bag.history.find((row) => row.step === 'collected'); if (first) first.hkName = change.collectedBy; }
    bag.editedAt = iso(); bag.editedByName = req.laundryUser.name;
    saveBag(bag);
    return res.json({ bag: shape(bag) });
  });

  // The laundry refuses some pieces, or the whole bag. A bag declined on arrival is received at the same moment.
  app.post('/api/laundry/bags/:id/decline', authMiddleware, access, (req, res) => {
    const bag = bags.get(req.params.id);
    if (!bag || bag.voided) return res.status(404).json({ message: 'That bag was not found.' });
    if (!isOpen(bag) || bag.status === 'out') return res.status(409).json({ message: 'This bag has already left the laundry.' });
    const { items, error } = readItems(req.body?.items);
    if (error) return res.status(400).json({ message: error === 'Count at least one item in the bag.' ? 'Choose at least one piece to decline.' : error });
    const already = declinedItems(bag);
    for (const [name, count] of Object.entries(items)) {
      const left = (bag.items[name] || 0) - (already[name] || 0);
      if (count > left) return res.status(400).json({ message: `${name}: only ${left} left in this bag to decline.` });
    }
    const reason = req.body?.reason;
    if (typeof reason !== 'string' || !Object.hasOwn(DECLINE_REASONS, reason)) return res.status(400).json({ message: 'Choose why the laundry declines it.' });
    const note = clean(req.body?.note, 200);
    if (reason === 'other' && !note) return res.status(400).json({ message: 'Write the reason in the note.' });
    const user = req.laundryUser;
    const at = iso();
    if (!bag.receivedAt) { receive(bag, user, at); bag.status = 'received'; bag.history.push({ step: 'received', at, byId: user.id, byName: user.name }); }
    bag.declined = [...(bag.declined || []), { id: randomUUID(), items, reason, note, at, byId: user.id, byName: user.name }];
    settleDeclined(bag);
    const why = `${DECLINE_REASONS[reason]}${note ? ` (${note})` : ''}`;
    bag.history.push({ step: 'declined', at, byId: user.id, byName: user.name, note: `${itemText(items)}: ${why}` });
    saveBag(bag);
    clearSteps(bag, false);
    for (const person of everyone()) {
      notify(person.id, { type: 'laundry', fromUserId: user.id, urgent: bag.speed === 'express', title: `Laundry declined ${allDeclined(bag) ? 'the whole bag' : 'some pieces'} · ${bagTitle(bag)}`, body: `${itemText(items)} · ${why} · by ${user.name}. Please tell the guest.`, link: link(bag) });
    }
    return res.status(201).json({ bag: shape(bag) });
  });

  // Undo a decline while the bag is still at the laundry: whoever declined it, or a manager.
  app.delete('/api/laundry/bags/:id/decline/:declineId', authMiddleware, access, (req, res) => {
    const bag = bags.get(req.params.id);
    const row = !bag?.voided && bag?.declined?.find((entry) => entry.id === req.params.declineId);
    if (!row) return res.status(404).json({ message: 'That declined laundry was not found.' });
    if (!isOpen(bag) || bag.status === 'out') return res.status(409).json({ message: 'This bag has already left the laundry.' });
    const user = req.laundryUser;
    if (row.byId !== user.id && !MANAGER_ROLES.includes(user.role)) return res.status(403).json({ message: `Only ${row.byName} or a manager can cancel this.` });
    bag.declined = bag.declined.filter((entry) => entry !== row);
    settleDeclined(bag);
    bag.history.push({ step: 'undeclined', at: iso(), byId: user.id, byName: user.name, note: itemText(row.items) });
    saveBag(bag);
    clearSteps(bag, false);
    for (const person of everyone()) notify(person.id, { type: 'laundry', fromUserId: user.id, urgent: bag.speed === 'express', title: `Laundry will do it after all · ${bagTitle(bag)}`, body: `${itemText(row.items)} · decline cancelled by ${user.name}`, link: link(bag) });
    return res.json({ bag: shape(bag) });
  });

  app.delete('/api/laundry/bags/:id', authMiddleware, access, (req, res) => {
    const bag = bags.get(req.params.id);
    if (!bag || bag.voided) return res.status(404).json({ message: 'That bag was not found.' });
    const own = bag.createdById === req.laundryUser.id && !bag.receivedAt;
    if (!MANAGER_ROLES.includes(req.laundryUser.role) && !own) return res.status(403).json({ message: 'Only a manager can delete a bag once the laundry has it.' });
    bag.voided = true; bag.voidedAt = iso(); bag.voidedById = req.laundryUser.id;
    clearReminders(bag);
    clearSteps(bag, true);
    saveBag(bag);
    return res.json({ ok: true });
  });

  app.post('/api/laundry/handovers', authMiddleware, access, (req, res) => {
    const user = req.laundryUser;
    const shift = SHIFTS[req.body?.shift] ? req.body.shift : null;
    if (!shift) return res.status(400).json({ message: 'Choose the shift.' });
    const receiver = users().find((entry) => entry.id === req.body?.toId && entry.active !== false && entry.role === 'laundry');
    const toName = receiver?.name || clean(req.body?.toName);
    if (!toName) return res.status(400).json({ message: 'Choose who takes over.' });
    if (receiver?.id === user.id) return res.status(400).json({ message: 'Hand over to someone else.' });
    const open = [...bags.values()].filter(isOpen).sort((a, b) => a.number - b.number)
      .map((bag) => ({ id: bag.id, number: bag.number, room: bag.room, status: bag.status, statusLabel: stepLabel(bag), speed: bag.speed, pieces: pieces(bag.items), declinedPieces: pieces(declinedItems(bag)), dueAt: bag.dueAt || null }));
    const row = { id: randomUUID(), shift, fromId: user.id, fromName: user.name, toId: receiver?.id || null, toName, notes: clean(req.body?.notes, 1000), bags: open, createdAt: iso() };
    handovers.set(row.id, row);
    save('laundry_handovers', row);
    broadcast();
    if (receiver) tellReceiver(row, user, 'Laundry handover for you');
    return res.status(201).json({ handover: row });
  });
  const tellReceiver = (row, user, title) => notify(row.toId, { type: 'laundry', fromUserId: user.id, title, body: `From ${row.fromName} · ${row.bags.length} open bag${row.bags.length === 1 ? '' : 's'}${row.notes ? ` · ${row.notes}` : ''}`, link: { page: 'laundry', handoverId: row.id } });

  // Correct a handover already sent (shift, who takes over, notes): the sender or a manager. The kept bags stay as they were.
  app.patch('/api/laundry/handovers/:id', authMiddleware, access, (req, res) => {
    const row = handovers.get(req.params.id);
    if (!row) return res.status(404).json({ message: 'That handover was not found.' });
    const user = req.laundryUser;
    if (row.fromId !== user.id && !MANAGER_ROLES.includes(user.role)) return res.status(403).json({ message: `Only ${row.fromName} or a manager can edit this handover.` });
    const body = req.body || {};
    const change = {};
    if ('shift' in body) { if (typeof body.shift !== 'string' || !Object.hasOwn(SHIFTS, body.shift)) return res.status(400).json({ message: 'Choose the shift.' }); change.shift = body.shift; }
    if ('notes' in body) change.notes = clean(body.notes, 1000);
    // An unchanged receiver is kept even if that account has since been closed.
    if ('toId' in body && body.toId !== row.toId) {
      const receiver = users().find((entry) => entry.id === body.toId && entry.active !== false && entry.role === 'laundry');
      if (!receiver) return res.status(400).json({ message: 'Choose who takes over.' });
      if (receiver.id === row.fromId) return res.status(400).json({ message: 'Hand over to someone else.' });
      change.toId = receiver.id; change.toName = receiver.name;
    }
    if (!Object.keys(change).some((key) => change[key] !== row[key])) return res.json({ handover: row });
    const before = row.toId;
    Object.assign(row, change, { editedAt: iso(), editedById: user.id, editedByName: user.name });
    save('laundry_handovers', row);
    broadcast();
    // Only the latest version stays in the bell, and only for the person who takes over now.
    for (const id of new Set([before, row.toId])) if (id) clearNotifications(id, (entry) => entry.type === 'laundry' && entry.link?.handoverId === row.id);
    if (row.toId) tellReceiver(row, user, row.toId === before ? 'Laundry handover changed' : 'Laundry handover for you');
    return res.json({ handover: row });
  });

  const dueText = (dueAt) => new Intl.DateTimeFormat('en-GB', { timeZone: process.env.APP_TIMEZONE || 'Africa/Dar_es_Salaam', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(dueAt));

  function sendReminders() {
    const time = now();
    for (const bag of bags.values()) {
      if (!remindable(bag)) continue;
      const overdue = Date.parse(bag.dueAt) < time;
      if (overdue && !bag.overdueAlertedAt) {
        bag.overdueAlertedAt = new Date(time).toISOString();
        save('laundry_bags', bag);
        for (const manager of managers()) notify(manager.id, { type: 'laundry', urgent: bag.speed === 'express', title: `${OVERDUE_TITLE} · ${bagTitle(bag)}`, body: `${LAUNDRY_SPEEDS[bag.speed]} · ${stepLabel(bag)} · was due ${dueText(bag.dueAt)}`, link: link(bag) });
      }
      if (time - (Date.parse(bag.remindedAt || bag.receivedAt) || 0) < remindEvery[bag.speed]) continue;
      bag.remindedAt = new Date(time).toISOString();
      save('laundry_bags', bag);
      const express = bag.speed === 'express';
      const stage = allDeclined(bag) && bag.status === 'ready' ? 'declined, waiting for a housekeeper to take it back to the room' : bag.status === 'ready' ? 'ready, waiting for a housekeeper to take it to the room' : bag.status === 'out' ? `with ${bag.deliveredBy} for delivery` : 'still at the laundry';
      for (const person of recipients()) {
        // Express rings even in quiet hours; Standard waits until they end.
        if (!express && quiet(person)) continue;
        clearNotifications(person.id, isReminder(bag));
        notify(person.id, { type: 'laundry_reminder', urgent: express, title: `${express ? 'Express' : 'Standard'} laundry: ${bagTitle(bag)}`, body: `${pieces(bag.items)} pieces · ${stage} · ${overdue ? `overdue since ${dueText(bag.dueAt)}` : `due back ${dueText(bag.dueAt)}`}. ${bag.status === 'out' ? 'Mark it returned when it is in the room.' : 'Enter the housekeeper when it goes to the room.'}`, link: link(bag) });
      }
    }
  }
  setInterval(sendReminders, checkMs).unref();

  // At start: tidy step alerts left from before only the latest step was kept.
  for (const user of users()) clearNotifications(user.id, (entry) => {
    const bag = entry.link?.page === 'laundry' && entry.link.id && ['laundry', 'laundry_reminder'].includes(entry.type) ? bags.get(entry.link.id) : null;
    if (!bag) return false;
    if (bag.voided) return true;
    if (bag.status !== 'returned' && (entry.type === 'laundry_reminder' || entry.title.startsWith(OVERDUE_TITLE))) return false;
    return entry.createdAt < bag.history.at(-1).at;
  });
}
