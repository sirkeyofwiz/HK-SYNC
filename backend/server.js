import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';
import Database from 'better-sqlite3';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import webpush from 'web-push';
import { registerStore } from './store.js';
import { registerAvailability } from './availability.js';
import { registerLaundry } from './laundry.js';
import { registerSupport } from './support.js';
import { registerTraining } from './training.js';
import { registerNotes } from './notes.js';
import { prepareRoomCare, registerRoomCare, ROOM_CARE } from './roomcare.js';
import { backupConfigured, runBackup, listSnapshots, databaseSnapshot, restoreIfRequested, describeError, DAILY_KEEP, MONTHLY_KEEP } from './backup.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Use Railway's mounted volume in production, local ./data folder in dev
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');

// Make sure the directory exists (Railway volume starts empty)
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const dataFilePath = path.join(DATA_DIR, 'db.json');
const databasePath = path.join(DATA_DIR, 'bahari.sqlite');
const PHOTO_DIR = path.join(DATA_DIR, 'report-photos');
// RESTORE_BACKUP=<backup name> swaps in a backup from the bucket before anything is opened (see backup.js).
// A failed restore must never stop the app: it logs the problem and carries on with the current data.
try {
  await restoreIfRequested({ dataDir: DATA_DIR, databasePath, uploadDir: path.join(DATA_DIR, 'uploads'), photoDir: PHOTO_DIR });
} catch (error) {
  console.error('RESTORE_BACKUP failed, keeping the current database:', describeError(error));
}
const database = new Database(databasePath);
database.pragma('journal_mode = WAL');
database.exec(`
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_groups (id TEXT PRIMARY KEY, data TEXT NOT NULL);
`);
const app = express();
// The web app's public address: always allowed to call the API, and the fallback for links in emails. This is the one
// place it is written in the API; CLIENT_URL and APP_URL (Railway settings) add to or override it.
const PRODUCTION_WEB_URL = 'https://bahari-operations-web-production.up.railway.app';
const allowedOrigins = [...new Set([
  ...(process.env.CLIENT_URL || 'http://localhost:5173,http://127.0.0.1:5173').split(',').map((origin) => origin.trim()).filter(Boolean),
  PRODUCTION_WEB_URL,
  // The installed Android app (Capacitor serves its bundled files from this address).
  'https://localhost'
])];
// The API only ever answers the app with JSON or files: forbid framing, sniffing, referrers and caching of private data.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store' // attachments set their own private cache below
  });
  if (process.env.NODE_ENV === 'production') res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
// After any successful change to reports, tasks, goals or staff accounts, tell every open app to reload.
// The signal carries no data: each app re-reads only what its own user is allowed to see.
const LIVE_CHANGE = /^\/api\/(reports|tasks|goals|users\/staff|users\/[^/]+\/(status|role))(\/|$)/;
app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && LIVE_CHANGE.test(req.path)) {
    res.on('finish', () => { if (res.statusCode < 400) io.emit('data:changed', { area: req.path.split('/')[2] }); });
  }
  next();
});
app.use(cors({
  origin: allowedOrigins,
  credentials: true,
}));
// Express 4 doesn't catch errors from async handlers: one bad request would crash the whole server for everyone.
// Wrap every route handler so thrown errors and rejected promises go to the error handler at the bottom instead.
const forwardErrors = (handler) => (typeof handler !== 'function' || handler.length > 3 ? handler : (req, res, next) => {
  try {
    const result = handler(req, res, next);
    if (result && typeof result.catch === 'function') result.catch(next);
  } catch (error) {
    next(error);
  }
});
for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
  const register = app[method].bind(app);
  app[method] = (route, ...handlers) => register(route, ...handlers.map(forwardErrors));
}
// Last safety net for anything outside a request (timers, sockets, push). A failed promise (a push that didn't go out)
// is logged and the server keeps serving. A thrown error can leave memory half-updated, so it is logged, the database
// is closed properly and the process exits; Railway's restart-on-failure brings a fresh copy up within seconds.
process.on('unhandledRejection', (error) => console.error('Unhandled rejection:', error));
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception, restarting:', error);
  try { database.close(); } catch { /* already closed */ }
  process.exit(1);
});
// Requests are small JSON, except a new report: its photos travel inside it (the server then keeps them as files, see
// "Report photos"), and 40 MB fits a full inspection with a
// photo on every line (~100 phone photos). That large limit is only granted after sign-in (see POST /api/reports),
// so nobody can make the server parse huge bodies on public routes such as sign-in.
const smallJson = express.json({ limit: '1mb' });
const reportJson = express.json({ limit: '40mb' });
// A new report and a store import (a year of the Excel store books) bring their own larger limits, after sign-in.
app.use((req, res, next) => (req.method === 'POST' && ['/api/reports', '/api/store/import'].includes(req.path) ? next() : smallJson(req, res, next)));
// Railway and Render sit one proxy in front of the app; without this every request's IP is the proxy's.
app.set('trust proxy', 1);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// A report's line list (entries / trolleys / pantries), skipping anything that isn't a proper line.
const reportLines = (report, key) => (Array.isArray(report?.data?.[key]) ? report.data[key].filter(isPlainObject) : []);
const DEFAULT_STATE = { users: [], messages: [], reports: [], tasks: [], goals: [], attachments: [], settings: [], notifications: [], subscriptions: [], chatGroups: [] };
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET must be configured in production.');
}
const JWT_SECRET = process.env.JWT_SECRET || 'local-development-secret';
// Dates (goals year, report-date limits, quiet hours) follow the hotel's clock, not the server's.
const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Africa/Dar_es_Salaam';
const onlineUsers = new Map(); // userId -> Set of socket ids
const roleReportTypes = {
  supervisor: ['neglected', 'quality', 'trolley_pantry', 'handover', 'guest_interaction', 'mattress_rotation', 'upholstery', 'drainage'],
  storekeeper: ['tools'],
  store_supervisor: ['tools'],
  driver: ['vehicle'],
  laundry: [],
  laundry_manager: [],
  manager: ['neglected', 'quality', 'trolley_pantry', 'handover', 'vehicle', 'tools', 'inspection_rate', 'guest_interaction', 'mattress_rotation', 'upholstery', 'drainage'],
  assistant_manager: ['neglected', 'quality', 'trolley_pantry', 'handover', 'vehicle', 'tools', 'inspection_rate', 'guest_interaction', 'mattress_rotation', 'upholstery', 'drainage']
};

function readState() {
  const tableCounts = ['users', 'messages', 'reports', 'tasks', 'goals', 'attachments', 'settings', 'notifications', 'subscriptions', 'chat_groups'].map((table) => database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
  if (tableCounts.every((count) => count === 0) && fs.existsSync(dataFilePath)) {
    const legacyState = JSON.parse(fs.readFileSync(dataFilePath, 'utf8'));
    const importState = database.transaction(() => {
      for (const [table, rows] of Object.entries(legacyState)) {
        if (!['users', 'messages', 'reports', 'tasks', 'goals', 'attachments', 'settings', 'notifications', 'subscriptions'].includes(table) || !Array.isArray(rows)) continue;
        const insert = database.prepare(`INSERT OR REPLACE INTO ${table} (id, data) VALUES (?, ?)`);
        rows.forEach((row) => insert.run(row.id, JSON.stringify(row)));
      }
    });
    importState();
  }
  const load = (table) => database.prepare(`SELECT data FROM ${table}`).all().map((row) => JSON.parse(row.data));
  return { users: load('users'), messages: load('messages'), reports: load('reports'), tasks: load('tasks'), goals: load('goals'), attachments: load('attachments'), settings: load('settings'), notifications: load('notifications'), subscriptions: load('subscriptions'), chatGroups: load('chat_groups') };
}

let state = readState();

const upsertStatements = Object.fromEntries(['users', 'messages', 'reports', 'tasks', 'goals', 'attachments', 'settings', 'notifications', 'subscriptions', 'chat_groups'].map((table) => [table, database.prepare(`INSERT OR REPLACE INTO ${table} (id, data) VALUES (?, ?)`)]));

// Persist only the row that changed; rewriting whole tables on every update gets slow as reports and photos accumulate.
function saveRow(table, row) {
  upsertStatements[table].run(row.id, JSON.stringify(row));
}

const deleteStatements = Object.fromEntries(['messages', 'attachments', 'notifications', 'subscriptions'].map((table) => [table, database.prepare(`DELETE FROM ${table} WHERE id = ?`)]));
function deleteRow(table, id) {
  deleteStatements[table].run(id);
}

if (!state.users || state.users.length === 0) {
  // Never seed a publicly known password in production: use SEED_MANAGER_PASSWORD, or generate one and print it once.
  const seedPassword = process.env.SEED_MANAGER_PASSWORD || (process.env.NODE_ENV === 'production' ? randomBytes(12).toString('base64url') : 'password123');
  state.users = [{
    id: randomUUID(),
    name: 'Manager',
    email: 'manager@bahari.local',
    avatar: 'https://ui-avatars.com/api/?name=Manager&background=2563eb&color=fff',
    role: 'manager',
    password: await bcrypt.hash(seedPassword, 10),
    active: true,
    status: 'offline',
    createdAt: new Date().toISOString(),
  }];
  saveRow('users', state.users[0]);
  console.log(process.env.SEED_MANAGER_PASSWORD
    ? 'Seeded default manager: manager@bahari.local (password from SEED_MANAGER_PASSWORD)'
    : `Seeded default manager: manager@bahari.local / ${seedPassword}`);
}

// HK Goals Tracker. Managers keep the roster names and SMART targets; every score is calculated from supervisor reports.
// The housekeeper list lives in the database and is edited on Goals; a new install starts with none (names are
// personal data and belong to each hotel, not to the code).
if (!state.goals.length) {
  const goals = {
    id: 'current',
    smartGoals: [
      { key: 'cleaning_level', label: 'Cleaning Level', target: 98 },
      { key: 'hygiene_standard', label: 'Hygiene Standard', target: 0 },
      { key: 'organization_supplies', label: 'Organization Supplies', target: 0 },
      { key: 'guest_interaction', label: 'Enhance Guest Interaction', target: 0 }
    ],
    hkProgress: []
  };
  state.goals.push(goals);
  saveRow('goals', goals);
} else {
  // Older rows stored typed-in scores, a Public Area table and SMART rates; keep only names and targets.
  const goals = state.goals.find((entry) => entry.id === 'current');
  if (goals && (goals.paProgress || 'year' in goals || goals.hkProgress.some((row) => Object.keys(row).length > 1) || goals.smartGoals.some((row) => 'rate' in row))) {
    delete goals.paProgress;
    delete goals.year;
    goals.hkProgress = goals.hkProgress.map((row) => ({ name: row.name }));
    goals.smartGoals = goals.smartGoals.map(({ key, label, target }) => ({ key, label, target: Number(target) || 0 }));
    saveRow('goals', goals);
    console.log('Goals: switched to scores calculated from reports (removed typed-in scores and the Public Area table).');
  }
}
// ReviewPro guest ratings (Department targets): how guests rate housekeeping on ReviewPro, as a %, for the same four
// categories as the SMART goals (Cleaning Level, Hygiene Standard, Organization Supplies, Guest Interaction). The manager
// checks ReviewPro often and types in the % he reads for any of the four, with the date; every update is kept for the
// trend. Each category also has a guest target % (saved with the SMART targets). User's choice, 2026-11-22.
// The earlier free rows (Booking.com, ReviewPro GRI) were dropped; any scores typed into them are kept as
// retiredReviewScores, not shown.
const GUEST_RATING_MAX_ENTRIES = 1000;
{
  const goals = state.goals.find((entry) => entry.id === 'current');
  if (goals) {
    let changed = false;
    if (Array.isArray(goals.reviewScores)) {
      if (goals.reviewScores.some((row) => row.entries?.length)) goals.retiredReviewScores = goals.reviewScores;
      delete goals.reviewScores;
      changed = true;
    }
    if (!Array.isArray(goals.guestRatings)) { goals.guestRatings = []; changed = true; }
    if (changed) saveRow('goals', goals);
  }
}
const byRatingDate = (a, b) => String(a.date).localeCompare(String(b.date)) || String(a.at).localeCompare(String(b.at));
// For one category: its updates oldest first, then the latest, the one before, and the last 12 for the trend line.
function guestRatingFor(goals, key) {
  const updates = (goals.guestRatings || []).filter((entry) => Number.isFinite(entry.scores?.[key])).sort(byRatingDate)
    .map((entry) => ({ id: entry.id, date: entry.date, score: entry.scores[key], by: entry.by }));
  return { latest: updates.at(-1) || null, previous: updates.at(-2) || null, history: updates.slice(-12), count: updates.length };
}

// The goals year runs 1 October – 30 September and rolls over by itself on 1 October (hotel time):
// points and averages start again from zero each year, and earlier years stay viewable.
const appToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const goalYearOf = (isoDate) => { const [year, month] = String(isoDate).split('-').map(Number); return month >= 10 ? year : year - 1; };
const currentGoalYear = () => goalYearOf(appToday());
function goalPeriod(startYear = currentGoalYear()) {
  return { startYear, start: `${startYear}-10-01`, end: `${startYear + 1}-09-30`, label: `${startYear}/${String(startYear + 1).slice(2)}`, current: startYear === currentGoalYear() };
}
// Every goals year from the first report to today, newest first.
function goalYears() {
  const current = currentGoalYear();
  const first = state.reports.reduce((earliest, report) => (/^\d{4}-\d{2}-\d{2}$/.test(String(report.date)) ? Math.min(earliest, goalYearOf(report.date)) : earliest), current);
  return Array.from({ length: current - first + 1 }, (_, index) => current - index);
}
// Supervisors: 500 points a year from Inspection Rate rooms that pass. Housekeepers: four targets a year, one per
// category (each score adds up to 10 points): Cleaning, Hygiene and Trolley & Pantry 150 each, Guest interaction 90.
// A housekeeper reaches their goal when all four are met.
const POINTS_TARGET = { supervisor: 500 };
const HK_TARGETS = { cleaning: 150, hygiene: 150, trolleyPantry: 150, guestInteraction: 90 };
const pointsTargets = (period) => ({ ...POINTS_TARGET, hk: HK_TARGETS, deadline: period.end, periodStart: period.start });
const inGoalPeriod = (report, period) => !report.voided && String(report.date) >= period.start && String(report.date) <= period.end;
const HK_POINT_TYPES = ['quality', 'neglected', 'trolley_pantry'];
const sum = (values) => values.reduce((total, value) => total + value, 0);
const nameKey = (name) => String(name || '').trim().toLowerCase();

// Supervisor points: every room total from Inspection Rate Program reports about them, plus a cumulative history.
// Supervisor points toward 500: only rooms that pass (36/60, or 30/50 for older five-item rooms) add their total; a failed
// room adds nothing. The room average (on the 60 scale) still counts every room, so it shows how they are really doing.
function supervisorPoints(period) {
  const passMark = IRP_PASS_MARK;
  const reports = state.reports.filter((report) => report.type === 'inspection_rate' && inGoalPeriod(report, period))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return state.users.filter((user) => user.role === 'supervisor' && user.active !== false).map((supervisor) => {
    let points = 0;
    let rooms = 0;
    let passedRooms = 0;
    let allTotals = 0;
    const history = [];
    for (const report of reports.filter((entry) => entry.data?.supervisorId === supervisor.id)) {
      const scored = scoredEntries(report).filter((entry) => scoreValues(entry).length);
      const passed = scored.filter((entry) => sum(scoreValues(entry)) >= roomPassMark(entry));
      points += sum(passed.map((entry) => sum(scoreValues(entry))));
      passedRooms += passed.length;
      allTotals += sum(scored.map(roomOn60));
      rooms += scored.length;
      history.push({ date: report.date, points });
    }
    return { id: supervisor.id, name: supervisor.name, points, sessions: history.length, rooms, passedRooms, passMark, roomAverage: rooms ? Number((allTotals / rooms).toFixed(1)) : null, lastInspected: history.at(-1)?.date || null, history };
  });
}

// HK points per category: a Quality Checklist room adds its cleaning score (room average) and its hygiene score
// (bathroom items); a Neglected Area line its "Cleaning" and "Hygiene"; a Trolley / Pantry line its average; a Guest
// Interaction Check the average of its three criteria. Each is out of 10, so 150 points is e.g. 15 rooms at 10/10.
function hkPoints(roster, period) {
  const totals = new Map();
  const add = (name, category, value) => {
    if (value === null || value === undefined || !Number.isFinite(value)) return false;
    const key = nameKey(name);
    const row = totals.get(key) || { name: String(name).trim(), rooms: 0, categories: Object.fromEntries(Object.keys(HK_TARGETS).map((column) => [column, { points: 0, count: 0 }])) };
    row.categories[category].points += value;
    row.categories[category].count += 1;
    totals.set(key, row);
    return true;
  };
  for (const report of state.reports) {
    if (!inGoalPeriod(report, period)) continue;
    for (const entry of scoredEntries(report)) {
      if (!entry.hkName) continue;
      if (report.type === 'guest_interaction') { const values = itemScores(entry, INTERACTION_ITEMS); add(entry.hkName, 'guestInteraction', values.length ? average(values) : null); continue; }
      if (!HK_POINT_TYPES.includes(report.type)) continue;
      const values = progressValues(report, entry);
      const counted = ['cleaning', 'hygiene', 'trolleyPantry'].map((column) => add(entry.hkName, column, values[column])).some(Boolean);
      if (counted) totals.get(nameKey(entry.hkName)).rooms += 1;
    }
  }
  const shape = (found, name, onRoster) => {
    const categories = Object.fromEntries(Object.entries(HK_TARGETS).map(([column, target]) => { const points = Number((found?.categories[column].points || 0).toFixed(1)); return [column, { points, count: found?.categories[column].count || 0, target, met: points >= target }]; }));
    const met = Object.values(categories).filter((category) => category.met).length;
    // How far along all four are, 0–100 (each category counts up to its target).
    const progress = Math.round((Object.values(categories).reduce((sum, category) => sum + Math.min(1, category.points / category.target), 0) / Object.keys(HK_TARGETS).length) * 100);
    return { name, rooms: found?.rooms || 0, categories, met, done: met === Object.keys(HK_TARGETS).length, progress, onRoster };
  };
  const rows = roster.map((person) => { const found = totals.get(nameKey(person.name)); totals.delete(nameKey(person.name)); return shape(found, person.name, true); });
  // Names typed in reports that don't match the roster (often typos) are listed separately, not counted in the pass rate.
  return [...rows, ...[...totals.values()].map((found) => shape(found, found.name, false))];
}

// Housekeeping progress columns, each an average of 1-10 scores from supervisor reports:
// cleaning = Quality room average + Neglected "Cleaning"; hygiene = Quality bathroom items + Neglected "Hygiene";
// guestInteraction = latest Guest Interaction Check (average of its three criteria); cleaningTime = the Quality Checklist box;
// trolleyPantry = Trolley / Pantry lines.
const BATHROOM_ITEMS = ['Shower', 'Toilet / WC', 'Counter / sink', 'Towel holder', 'Mirror / glass'];
const HK_REVIEW_ITEMS = ['Guest interaction', 'Cleaning time'];
const PROGRESS_COLUMNS = ['cleaning', 'hygiene', 'guestInteraction', 'cleaningTime', 'trolleyPantry'];
const SMART_SOURCES = { cleaning_level: 'cleaning', hygiene_standard: 'hygiene', organization_supplies: 'trolleyPantry' };
const INTERACTION_ITEMS = ['English level', 'Guest approaching', 'Introduction'];
// "Guest-ready" for the SMART goal: the latest check scores 8+ on all three criteria.
const GUEST_READY = 8;
const average = (values) => (values.length ? sum(values) / values.length : null);
const round1 = (value) => (value === null ? null : Number(value.toFixed(1)));
function itemScore(entry, key) {
  const value = entry.scores?.[key];
  if (value === '' || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
const itemScores = (entry, keys) => keys.map((key) => itemScore(entry, key)).filter((value) => value !== null);

function progressValues(report, entry) {
  if (report.type === 'quality') {
    const roomItems = Object.keys(entry.scores || {}).filter((key) => !HK_REVIEW_ITEMS.includes(key));
    return { cleaning: average(itemScores(entry, roomItems)), hygiene: average(itemScores(entry, BATHROOM_ITEMS)), cleaningTime: itemScore(entry, 'Cleaning time') };
  }
  if (report.type === 'neglected') return { cleaning: itemScore(entry, 'Cleaning'), hygiene: itemScore(entry, 'Hygiene') };
  if (report.type === 'trolley_pantry') return { trolleyPantry: average(scoreValues(entry)) };
  return {};
}

// Collects every column value this financial year, per housekeeper (by name) and for the whole team.
function progressTotals(period) {
  const people = new Map();
  const team = Object.fromEntries(PROGRESS_COLUMNS.map((column) => [column, []]));
  for (const report of state.reports) {
    if (!HK_POINT_TYPES.includes(report.type) || !inGoalPeriod(report, period)) continue;
    for (const entry of scoredEntries(report)) {
      for (const [column, value] of Object.entries(progressValues(report, entry))) {
        if (value === null || value === undefined) continue;
        team[column].push(value);
        if (!entry.hkName) continue;
        const person = people.get(nameKey(entry.hkName)) || {};
        (person[column] ||= []).push(value);
        people.set(nameKey(entry.hkName), person);
      }
    }
  }
  return { people, team };
}

// Skills improve, so the most recent Guest Interaction Check is the housekeeper's current level.
function latestInteractionChecks(period) {
  const latest = new Map();
  const reports = state.reports.filter((report) => report.type === 'guest_interaction' && inGoalPeriod(report, period))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.createdAt).localeCompare(String(b.createdAt)));
  for (const report of reports) {
    for (const entry of scoredEntries(report)) {
      const scores = Object.fromEntries(INTERACTION_ITEMS.map((item) => [item, itemScore(entry, item)]));
      const values = Object.values(scores).filter((value) => value !== null);
      if (!entry.hkName || !values.length) continue;
      const key = nameKey(entry.hkName);
      latest.set(key, { date: report.date, scores, average: average(values), ready: values.length === INTERACTION_ITEMS.length && values.every((value) => value >= GUEST_READY), checks: (latest.get(key)?.checks || 0) + 1 });
    }
  }
  return latest;
}

// Roster names and SMART targets are shared by every year; all scores come from that year's reports.
function goalsResponse(period = goalPeriod()) {
  const goals = state.goals.find((entry) => entry.id === 'current');
  const { people, team } = progressTotals(period);
  const interaction = latestInteractionChecks(period);
  const hkProgress = goals.hkProgress.map(({ name }) => {
    const person = people.get(nameKey(name)) || {};
    const check = interaction.get(nameKey(name));
    const scores = Object.fromEntries(PROGRESS_COLUMNS.map((column) => [column, round1(average(person[column] || []))]));
    const counts = Object.fromEntries(PROGRESS_COLUMNS.map((column) => [column, (person[column] || []).length]));
    scores.guestInteraction = check ? round1(check.average) : null;
    counts.guestInteraction = check?.checks || 0;
    return { name, scores, counts, interaction: check ? { date: check.date, scores: check.scores, ready: check.ready } : null };
  });
  const ready = hkProgress.filter((row) => row.interaction?.ready).length;
  const checked = hkProgress.filter((row) => row.interaction).length;
  // SMART rate = the team's average score in that area, as a percentage (8.6/10 -> 86%).
  const smartGoals = goals.smartGoals.map((goal) => {
    if (goal.key === 'guest_interaction') {
      // Share of the whole roster that is guest-ready; anyone never checked counts as not yet.
      return { ...goal, rate: hkProgress.length ? Math.round(ready / hkProgress.length * 100) : 0, samples: hkProgress.length, detail: `${ready} of ${hkProgress.length} HK guest-ready (all three 8+) · ${checked} checked` };
    }
    const values = team[SMART_SOURCES[goal.key]] || [];
    return { ...goal, rate: values.length ? Math.round(average(values) * 10) : 0, samples: values.length };
  }).map((goal) => ({ ...goal, guestTarget: goal.guestTarget ?? null, guest: guestRatingFor(goals, goal.key) }));
  return {
    id: goals.id, updatedAt: goals.updatedAt, updatedBy: goals.updatedBy,
    year: period.label, startYear: period.startYear, current: period.current, years: goalYears(),
    targets: pointsTargets(period), smartGoals, hkProgress,
    supervisorPoints: supervisorPoints(period), hkPoints: hkPoints(goals.hkProgress, period),
    guestRatings: [...(goals.guestRatings || [])].sort(byRatingDate).reverse().slice(0, 100)
  };
}

const percent = (value) => Math.min(100, Math.max(0, Math.round(Number(value) || 0)));
const cleanName = (value) => String(value || '').trim().slice(0, 80);
// Only what managers may set: SMART targets (only for goals that already exist) and roster names.
const GOALS_SHAPE = {
  smartGoals: (rows, goals) => goals.smartGoals.map((goal) => {
    const row = rows.find((entry) => entry?.key === goal.key);
    const guest = row && 'guestTarget' in row ? row.guestTarget : goal.guestTarget;
    return { ...goal, target: percent(row?.target ?? goal.target), guestTarget: guest === '' || guest === null || guest === undefined || !Number(guest) ? null : percent(guest) };
  }),
  hkProgress: (rows) => rows.map((row) => ({ name: cleanName(row.name) }))
};

// ---------- Housekeeper profiles ----------
// Strength = item averaging 8+, weakness = under 7. One score is enough to judge an item, so a problem is spotted
// early (user's choice, 2026-10-25; was 3 scores).
const PROFILE_MIN_SCORES = 1;
const STRENGTH_AT = 8;
const WEAKNESS_BELOW = 7;
const PROFILE_GROUPS = ['Room quality', 'Neglected areas', 'Trolley', 'Pantry', 'Guest interaction'];
const TYPE_LABELS = { quality: 'Quality Checklist', neglected: 'Neglected Area', trolley_pantry: 'Trolley / Pantry', guest_interaction: 'Guest Interaction Check' };
const inProfilePeriod = (report, period) => (period === 'all' ? !report.voided : inGoalPeriod(report, goalPeriod()));

// Every scored line about a housekeeper, labelled so items from different report types never mix.
function profileLines(report) {
  const list = (key) => reportLines(report, key).map((entry) => ({ entry, list: key, index: report.data[key].indexOf(entry) }));
  switch (report.type) {
    case 'quality': return list('entries').map(({ entry, ...at }) => ({ entry, ...at, group: 'Room quality', prefix: '', place: entry.room ? `Room ${entry.room}` : '' }));
    case 'neglected': return list('entries').map(({ entry, ...at }) => ({ entry, ...at, group: 'Neglected areas', prefix: 'Neglected: ', place: entry.room || report.data?.area || '' }));
    case 'trolley_pantry': return [
      ...list('trolleys').map(({ entry, ...at }) => ({ entry, ...at, group: 'Trolley', prefix: 'Trolley: ', place: entry.block ? `Block ${entry.block}` : 'Trolley' })),
      ...list('pantries').map(({ entry, ...at }) => ({ entry, ...at, group: 'Pantry', prefix: 'Pantry: ', place: entry.block ? `Block ${entry.block}` : 'Pantry' }))
    ];
    case 'guest_interaction': return list('entries').map(({ entry, ...at }) => ({ entry, ...at, group: 'Guest interaction', prefix: '', place: '' }));
    default: return [];
  }
}

// One pass over the reports: per-person items, rooms and guest checks, plus team values per item.
function buildProfiles(period) {
  const people = new Map();
  const team = new Map();
  const reports = state.reports.filter((report) => TYPE_LABELS[report.type] && inProfilePeriod(report, period))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.createdAt).localeCompare(String(b.createdAt)));
  for (const report of reports) {
    for (const line of profileLines(report)) {
      const scored = Object.keys(line.entry?.scores || {}).map((key) => [line.prefix + key, itemScore(line.entry, key)]).filter(([, value]) => value !== null);
      for (const [label, value] of scored) {
        if (!team.has(label)) team.set(label, []);
        team.get(label).push(value);
      }
      // A remark counts even on a line left unscored (guest interaction coaching notes too).
      const remark = String(line.entry?.remarks || '').trim();
      if (!line.entry?.hkName || (!scored.length && !remark)) continue;
      const key = nameKey(line.entry.hkName);
      const person = people.get(key) || { items: new Map(), rooms: [], checks: [], remarks: [] };
      for (const [label, value] of scored) {
        const item = person.items.get(label) || { label, group: line.group, values: [] };
        item.values.push(value);
        person.items.set(label, item);
      }
      const lineAverage = scored.length ? round1(average(scored.map(([, value]) => value))) : null;
      if (remark) person.remarks.push({ reportId: report.id, line: { list: line.list, index: line.index }, date: report.date, createdAt: report.createdAt || '', type: report.type, place: line.place, block: report.data?.block || report.data?.area || '', score: lineAverage, text: remark, by: userName(report.submittedBy), byId: report.submittedBy });
      if (!scored.length) { people.set(key, person); continue; }
      if (report.type === 'guest_interaction') {
        person.checks.push({ reportId: report.id, createdAt: report.createdAt || '', kind: report.type, type: TYPE_LABELS[report.type], date: report.date, scores: Object.fromEntries(INTERACTION_ITEMS.map((item) => [item, itemScore(line.entry, item)])), average: lineAverage, note: line.entry.remarks || '' });
      } else {
        person.rooms.push({ reportId: report.id, date: report.date, createdAt: report.createdAt || '', kind: report.type, type: TYPE_LABELS[report.type], place: line.place, average: lineAverage, remarks: line.entry.remarks || '' });
      }
      people.set(key, person);
    }
  }
  return { people, team };
}

function profileFor(name, { people, team }) {
  const person = people.get(nameKey(name)) || { items: new Map(), rooms: [], checks: [], remarks: [] };
  const items = [...person.items.values()].map((item) => ({ label: item.label, group: item.group, average: round1(average(item.values)), count: item.values.length, team: round1(average(team.get(item.label) || [])) }))
    .sort((a, b) => PROFILE_GROUPS.indexOf(a.group) - PROFILE_GROUPS.indexOf(b.group) || a.average - b.average);
  const rated = items.filter((item) => item.count >= PROFILE_MIN_SCORES);
  // The trend charts take rooms and Guest Interaction Checks alike (a check is one score, like one room).
  const scoredLines = [...person.rooms, ...person.checks.map((check) => ({ reportId: check.reportId, date: check.date, createdAt: check.createdAt, kind: check.kind, type: check.type, place: '', average: check.average }))]
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.createdAt).localeCompare(String(b.createdAt)));
  const months = new Map();
  for (const room of scoredLines) {
    const month = String(room.date).slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(room.average);
  }
  // The same rooms per inspection (one report = one inspection): the latest 30, oldest first, for the trend chart.
  const inspections = new Map();
  for (const room of scoredLines) {
    const visit = inspections.get(room.reportId) || { reportId: room.reportId, date: room.date, kind: room.kind, type: room.type, places: [], values: [] };
    visit.places.push(room.place);
    visit.values.push(room.average);
    inspections.set(room.reportId, visit);
  }
  return {
    name,
    rooms: person.rooms.length,
    average: round1(average(person.rooms.map((room) => room.average))),
    lastInspected: person.rooms.at(-1)?.date || null,
    strengths: rated.filter((item) => item.average >= STRENGTH_AT).sort((a, b) => b.average - a.average || b.count - a.count).slice(0, 3),
    weaknesses: rated.filter((item) => item.average < WEAKNESS_BELOW).sort((a, b) => a.average - b.average || b.count - a.count).slice(0, 3),
    items,
    trend: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, values]) => ({ month, average: round1(average(values)), rooms: values.length })),
    byInspection: [...inspections.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(-30).map(({ values, places, ...visit }) => ({ ...visit, places: places.filter(Boolean).slice(0, 8), rooms: values.length, average: round1(average(values)) })),
    // Remarks have their own list now, so flagged rooms are the low-scoring ones.
    flagged: person.rooms.filter((room) => room.average < 6).reverse().slice(0, 10),
    remarks: [...person.remarks].reverse().slice(0, 300),
    checks: [...person.checks].reverse().slice(0, 10).map(({ reportId, createdAt, kind, type, ...check }) => check),
    // The latest Guest Interaction Check is their current level (skills improve), for "What needs attention".
    guestInteraction: [...person.checks].sort((a, b) => String(a.date).localeCompare(String(b.date))).at(-1)?.average ?? null
  };
}

{
  let linked = 0;
  for (const report of state.reports.filter((entry) => entry.type === 'handover' && entry.data && !entry.data.receivedById)) {
    const receiver = handoverReceiver(report.data, report.submittedBy);
    if (!receiver) continue;
    report.data.receivedById = receiver.id;
    saveRow('reports', report);
    linked += 1;
  }
  if (linked) console.log(`Linked ${linked} earlier shift handover${linked === 1 ? '' : 's'} to the person receiving it.`);
}

const server = app.listen(process.env.PORT || 5000, () => {
  console.log(`HK SYNC backend running on port ${process.env.PORT || 5000}`);
});

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST']
  }
});

function createToken(user) {
  return jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
}

function sanitizeUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role || 'supervisor',
    active: user.active !== false,
    avatar: user.avatar,
    status: user.status,
    createdAt: user.createdAt,
    isOnline: (onlineUsers.get(user.id)?.size || 0) > 0
  };
}

function requireManager(req, res, next) {
  const user = state.users.find((entry) => entry.id === req.user.id);
  if (!user || !['manager', 'assistant_manager'].includes(user.role)) {
    return res.status(403).json({ message: 'Manager access required.' });
  }
  req.currentUser = user;
  next();
}

function currentUser(req) {
  return state.users.find((user) => user.id === req.user.id);
}

function scoreValues(entry) {
  if (!entry || !entry.scores) return [];
  // Blank fields are "not scored", not zero.
  return Object.values(entry.scores).filter((score) => score !== '' && score !== null).map(Number).filter((score) => Number.isFinite(score));
}

// Inspection Rate Program: a room passes at an average of 6 per item, 36/60 (30/50 for older five-item rooms; lowered from 40/50 on 2026-11-01);
// rooms below that are flagged and must be re-cleaned before check-in. The app uses the same mark (IRP_PASS).
const FLAG_THRESHOLDS = { inspection_rate: 6 };

// Older reports carry a placeholder `entries` item on every type, so only read the lists that belong to the report type.
function scoredEntries(report) {
  const list = (key) => reportLines(report, key);
  if (report.type === 'trolley_pantry') return [...list('trolleys'), ...list('pantries')];
  return ['vehicle', 'handover'].includes(report.type) ? [] : list('entries');
}

function reportSummary(report) {
  const entries = scoredEntries(report);
  const threshold = FLAG_THRESHOLDS[report.type] ?? 6;
  const scores = entries.flatMap(scoreValues);
  const badVehicleItems = Object.values(report.data?.vehicle || {}).filter((value) => value === 'Not OK').length;
  const hasBadVehicle = badVehicleItems > 0;
  // Report-level remarks (handover, vehicle notes) are information, not a problem: a handover is flagged only when
  // the supervisor ticks "Needs a manager", and a vehicle checklist only when an item is Not OK.
  const needsManager = report.type === 'handover' && report.data?.needsManager === true;
  // A room needs attention for a low score (or a Broken / Issue status) only. Supervisors write a remark on most rooms,
  // good ones too, so a remark alone doesn't flag it; remarks still show on the report and in "Remarks from inspections".
  const flaggedEntries = entries.filter((entry) => {
    const values = scoreValues(entry);
    const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 10;
    return average < threshold || entry.status === 'Broken' || entry.status === 'Issue';
  });
  return {
    itemCount: entries.length || (report.data?.items ? report.data.items.length : 0),
    average: scores.length ? Number((scores.reduce((sum, value) => sum + value, 0) / scores.length).toFixed(1)) : 0,
    flagged: Boolean(hasBadVehicle || flaggedEntries.length || needsManager),
    flaggedCount: flaggedEntries.length + badVehicleItems + (needsManager ? 1 : 0)
  };
}

function withoutPhotos(data) {
  if (!data) return data;
  if (!isPlainObject(data)) return {};
  const strip = (entries) => Array.isArray(entries) ? entries.filter(isPlainObject).map(({ photo, photoFile, ...entry }) => ({ ...entry, hasPhoto: Boolean(photo || photoFile) })) : entries;
  return { ...data, entries: strip(data.entries), trolleys: strip(data.trolleys), pantries: strip(data.pantries) };
}

// ---------- Report photos ----------
// Report photos are files on the data volume, named by a fingerprint (SHA-256) of the picture: the same photo is stored
// once, however often a report is edited. A report line keeps only `photoFile`, so reports stay small in memory and in
// the database. The app still sends and receives `photo` as a data: URL; the server converts on the way in and out.
// The nightly backup copies new photo files to the bucket (photos/<name>), and a restore brings missing ones back.
const PHOTO_LISTS = ['entries', 'trolleys', 'pantries'];
const PHOTO_EXTENSIONS = { jpeg: 'jpg', png: 'png', webp: 'webp' };
const PHOTO_TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const PHOTO_FILE_NAME = /^[0-9a-f]{64}\.(jpg|png|webp)$/;
fs.mkdirSync(PHOTO_DIR, { recursive: true });

function savePhotoFile(dataUrl) {
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return null;
  const bytes = Buffer.from(match[2], 'base64');
  const name = `${createHash('sha256').update(bytes).digest('hex')}.${PHOTO_EXTENSIONS[match[1]]}`;
  const target = path.join(PHOTO_DIR, name);
  if (!fs.existsSync(target)) {
    // Write to a temporary name first, so a crash never leaves a half-written photo under the real name.
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, bytes);
    fs.renameSync(temp, target);
  }
  return name;
}

// Before a report is saved: every photo the app sent becomes a file. A `photoFile` sent by the app is never trusted.
function storeReportPhotos(data) {
  for (const key of PHOTO_LISTS) {
    if (!Array.isArray(data?.[key])) continue;
    for (const line of data[key]) {
      if (!isPlainObject(line)) continue;
      delete line.photoFile;
      const name = typeof line.photo === 'string' && line.photo ? savePhotoFile(line.photo) : null;
      delete line.photo;
      if (name) line.photoFile = name;
    }
  }
  return data;
}

// Reports saved before photos became files still carry them inline; returns true when it moved any.
function movePhotosToFiles(report) {
  const inline = PHOTO_LISTS.some((key) => reportLines(report, key).some((line) => typeof line.photo === 'string' && line.photo));
  if (inline) storeReportPhotos(report.data);
  return inline;
}

// For the full report view: the same `photo` data: URLs the app has always received. A missing file shows no photo.
function withPhotos(data) {
  if (!isPlainObject(data)) return data;
  const copy = { ...data };
  for (const key of PHOTO_LISTS) {
    if (!Array.isArray(data[key])) continue;
    copy[key] = data[key].map((line) => {
      if (!isPlainObject(line) || !line.photoFile) return line;
      const { photoFile, ...rest } = line;
      const file = path.join(PHOTO_DIR, photoFile);
      if (!PHOTO_FILE_NAME.test(photoFile) || !fs.existsSync(file)) {
        console.error(`Report photo missing: ${photoFile}`);
        return { ...rest, photo: null };
      }
      return { ...rest, photo: `data:${PHOTO_TYPES[photoFile.split('.').pop()]};base64,${fs.readFileSync(file).toString('base64')}` };
    });
  }
  return copy;
}

const photoFileNames = () => [...new Set(state.reports.flatMap((report) => PHOTO_LISTS.flatMap((key) => reportLines(report, key).map((line) => line.photoFile)).filter(Boolean)))];

{
  // One-off move of older inline photos into files, report by report. Files are written before the report row is
  // updated, so stopping half-way only leaves spare files; the next start carries on from where it stopped.
  let moved = 0;
  for (const report of state.reports) {
    if (!movePhotosToFiles(report)) continue;
    saveRow('reports', report);
    moved += 1;
  }
  if (moved) console.log(`Report photos: moved the photos of ${moved} report${moved === 1 ? '' : 's'} into files.`);
  // SQLite keeps the space the photos used, and backups would copy it too: compact the database once. It needs free
  // room on the volume about the size of the database; without it nothing changes and the next start tries again.
  const record = state.settings.find((entry) => entry.id === 'report-photos');
  if (moved || !record?.compactedAt) {
    try {
      database.exec('VACUUM');
      database.pragma('wal_checkpoint(TRUNCATE)');
      const done = { ...record, id: 'report-photos', compactedAt: new Date().toISOString() };
      state.settings = [...state.settings.filter((entry) => entry.id !== 'report-photos'), done];
      saveRow('settings', done);
      console.log(`Report photos: database compacted to ${Math.round(fs.statSync(databasePath).size / 1048576)} MB.`);
    } catch (error) {
      console.error('Report photos: compacting the database failed, it will be retried on the next start:', error.message);
    }
  }
}

function attachmentView(id) {
  const attachment = state.attachments.find((entry) => entry.id === id);
  return attachment ? { id: attachment.id, name: attachment.name, type: attachment.type, size: attachment.size, kind: attachment.kind, duration: attachment.duration || null } : null;
}

function buildMessageEntry(message) {
  const deleted = Boolean(message.deletedAt);
  const replied = message.replyTo ? state.messages.find((entry) => entry.id === message.replyTo) : null;
  return {
    id: message.id,
    senderId: message.senderId,
    receiverId: message.receiverId || null,
    groupId: message.groupId || null,
    system: Boolean(message.system),
    text: deleted ? '' : message.text,
    createdAt: message.createdAt,
    // In a group, "read" means every other current member has read it; seenBy counts them for "Seen by 3".
    read: message.groupId ? groupReadByAll(message) : Boolean(message.read),
    seenBy: message.groupId ? (message.readBy || []).filter((id) => id !== message.senderId && isGroupMember(groupById(message.groupId), id)).length : null,
    editedAt: message.editedAt || null,
    deleted,
    attachments: deleted ? [] : (message.attachments || []).map(attachmentView).filter(Boolean),
    forwardedFrom: deleted ? null : message.forwardedFrom || null,
    replyTo: !deleted && replied ? {
      id: replied.id,
      senderId: replied.senderId,
      deleted: Boolean(replied.deletedAt),
      text: replied.deletedAt ? '' : String(replied.text || '').slice(0, 160),
      attachmentKind: !replied.deletedAt && replied.attachments?.length ? attachmentView(replied.attachments[0])?.kind || null : null,
      shareKind: !replied.deletedAt ? replied.share?.kind || null : null
    } : null,
    reactions: deleted ? {} : message.reactions || {},
    share: deleted ? null : shareView(message.share)
  };
}

// JWT iat has one-second precision, so compare at that precision.
function issuedBeforePasswordChange(decoded, user) {
  return Boolean(user.passwordChangedAt) && decoded.iat < Math.floor(user.passwordChangedAt / 1000);
}

function setPassword(user, hashedPassword) {
  user.password = hashedPassword;
  user.passwordChangedAt = Date.now();
  delete user.resetTokenHash;
  delete user.resetTokenExpiresAt;
}

// Password reset links point at the frontend; APP_URL overrides, otherwise the first CLIENT_URL origin.
const APP_URL = (process.env.APP_URL || (process.env.CLIENT_URL || '').split(',')[0].trim()
  || (process.env.NODE_ENV === 'production' ? PRODUCTION_WEB_URL : 'http://localhost:5173')).replace(/\/+$/, '');
const emailConfigured = Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
// Without email in production nobody could receive a self-service link, so staff are pointed to a manager instead.
// Development keeps the flow on (the link comes back in the response) so it can be tested locally.
const selfServiceReset = emailConfigured || process.env.NODE_ENV !== 'production';

function issueResetLink(user, ttlMs) {
  const resetToken = randomBytes(32).toString('hex');
  user.resetTokenHash = createHash('sha256').update(resetToken).digest('hex');
  user.resetTokenExpiresAt = Date.now() + ttlMs;
  saveRow('users', user);
  return { resetToken, resetLink: `${APP_URL}/?reset=${resetToken}` };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

// Sends through Resend's HTTP API (https://resend.com/docs/api-reference/emails/send-email); no SDK needed.
async function sendResetEmail(user, resetLink, validFor) {
  if (!emailConfigured) return false;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [user.email],
      subject: 'Reset your HK SYNC password',
      text: `Hello ${user.name},\n\nUse this link to set a new HK SYNC password (valid for ${validFor}):\n${resetLink}\n\nIf you didn't ask for this, you can ignore this email.`,
      html: `<p>Hello ${escapeHtml(user.name)},</p><p><a href="${resetLink}">Set a new HK SYNC password</a> (valid for ${validFor}).</p><p>If you didn't ask for this, you can ignore this email.</p>`
    })
  });
  if (!response.ok) throw new Error(`Resend responded ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return true;
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ message: 'Authentication required.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = state.users.find((entry) => entry.id === decoded.id);
    if (!user || user.active === false || issuedBeforePasswordChange(decoded, user)) {
      return res.status(401).json({ message: 'This account is no longer active.' });
    }
    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({ message: 'Invalid or expired token.' });
  }
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, message: 'HK SYNC backend is running.' });
});

// Brute-force protection: count failed sign-ins per account and per client IP in a fixed window.
// The IP limit is generous because staff on the hotel Wi-Fi share one public address.
// Defaults: 5 wrong passwords lock an account and 50 lock a network, for 15 minutes. Railway variables can relax them
// (e.g. during launch week): LOGIN_MAX_ATTEMPTS, LOGIN_MAX_ATTEMPTS_PER_NETWORK, LOGIN_LOCK_MINUTES.
const envNumber = (name, fallback) => { const value = Number(process.env[name]); return Number.isInteger(value) && value > 0 ? value : fallback; };
const LOGIN_WINDOW_MS = envNumber('LOGIN_LOCK_MINUTES', 15) * 60 * 1000;
const LOGIN_LIMITS = { account: envNumber('LOGIN_MAX_ATTEMPTS', 5), ip: envNumber('LOGIN_MAX_ATTEMPTS_PER_NETWORK', 50) };
const loginFailures = new Map();

function failuresFor(key) {
  const entry = loginFailures.get(key);
  if (!entry || entry.resetAt <= Date.now()) {
    loginFailures.delete(key);
    return null;
  }
  return entry;
}

function recordLoginFailure(key) {
  const entry = failuresFor(key);
  if (entry) entry.count += 1;
  else loginFailures.set(key, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
}

setInterval(() => loginFailures.forEach((entry, key) => failuresFor(key)), LOGIN_WINDOW_MS).unref();

// Railway's edge documents X-Real-IP as the client address; elsewhere (Render, local) rely on trust proxy + req.ip.
function clientIp(req) {
  return (process.env.RAILWAY_ENVIRONMENT && req.get('x-real-ip')) || req.ip;
}

app.post('/api/auth/login', async (req, res) => {
  const accountKey = `account:${String(req.body?.email || '').trim().toLowerCase()}`;
  const ipKey = `ip:${clientIp(req)}`;
  const blocked = [[accountKey, LOGIN_LIMITS.account], [ipKey, LOGIN_LIMITS.ip]]
    .map(([key, limit]) => failuresFor(key)?.count >= limit ? failuresFor(key) : null)
    .find(Boolean);
  if (blocked) {
    const minutes = Math.ceil((blocked.resetAt - Date.now()) / 60000);
    res.set('Retry-After', String(Math.ceil((blocked.resetAt - Date.now()) / 1000)));
    return res.status(429).json({ message: `Too many failed sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` });
  }

  const { email, password } = req.body || {};

  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return res.status(400).json({ message: 'Email and password are required.' });
  }

  const user = state.users.find((entry) => entry.email.toLowerCase() === String(email).toLowerCase());
  if (!user || !(await bcrypt.compare(String(password), user.password))) {
    recordLoginFailure(accountKey);
    recordLoginFailure(ipKey);
    return res.status(401).json({ message: 'Invalid email or password.' });
  }
  loginFailures.delete(accountKey);
  if (user.active === false) {
    return res.status(403).json({ message: 'This account is inactive. Contact a manager.' });
  }

  user.status = 'online';
  saveRow('users', user);

  const token = createToken(user);
  return res.json({ token, user: sanitizeUser(user) });
});

app.get('/api/auth/options', (req, res) => {
  res.json({ emailReset: selfServiceReset });
});

app.post('/api/auth/forgot-password', async (req, res) => {
  if (!selfServiceReset) return res.json({ message: "Password reset by email isn't set up. Ask a manager to send you a reset link." });
  const email = String(req.body?.email || '').trim().toLowerCase();
  const response = { message: "If that account exists, we've emailed a link to reset the password. Ask a manager if it doesn't arrive." };
  const emailKey = `forgot:${email}`;
  const ipKey = `forgot-ip:${clientIp(req)}`;
  if ((failuresFor(ipKey)?.count || 0) >= 10) {
    return res.status(429).json({ message: 'Too many reset requests. Try again later.' });
  }
  recordLoginFailure(ipKey);
  // Cap emails per address so the form can't be used to flood someone's inbox; the response doesn't change.
  if ((failuresFor(emailKey)?.count || 0) >= 3) return res.json(response);
  recordLoginFailure(emailKey);

  const user = state.users.find((entry) => entry.email === email && entry.active !== false);
  if (user) {
    const { resetToken, resetLink } = issueResetLink(user, 60 * 60 * 1000);
    try {
      await sendResetEmail(user, resetLink, '1 hour');
    } catch (error) {
      console.error('Password reset email failed:', error.message);
    }
    if (process.env.NODE_ENV !== 'production') response.resetToken = resetToken;
  }
  return res.json(response);
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || !token || typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ message: 'A reset token and password of at least 8 characters are required.' });
  }
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const user = state.users.find((entry) => entry.resetTokenHash === tokenHash && Number(entry.resetTokenExpiresAt) > Date.now());
  if (!user) return res.status(400).json({ message: 'This reset link is invalid or expired.' });
  setPassword(user, await bcrypt.hash(password, 10));
  saveRow('users', user);
  io.in(user.id).disconnectSockets(true);
  return res.json({ message: 'Password reset successfully. You can now sign in.' });
});

app.get('/api/users/me', authMiddleware, (req, res) => {
  const user = state.users.find((entry) => entry.id === req.user.id);

  if (!user) {
    return res.status(404).json({ message: 'User not found.' });
  }

  return res.json({ user: sanitizeUser(user) });
});

app.post('/api/users/me/password', authMiddleware, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({ message: 'Your current password and a new password of at least 8 characters are required.' });
  }
  const user = currentUser(req);
  if (!user) return res.status(404).json({ message: 'User not found.' });
  if (!(await bcrypt.compare(currentPassword, user.password))) {
    return res.status(400).json({ message: 'Your current password is incorrect.' });
  }
  setPassword(user, await bcrypt.hash(newPassword, 10));
  saveRow('users', user);
  // Other sessions (other devices, or someone with the old password) are now signed out; this one gets a fresh token.
  io.in(user.id).disconnectSockets(true);
  return res.json({ message: 'Password changed. Other devices have been signed out.', token: createToken(user) });
});

app.get('/api/users', authMiddleware, (req, res) => {
  const { q = '' } = req.query;
  const term = String(q).trim().toLowerCase();

  const results = state.users
    .filter((user) => user.id !== req.user.id)
    .filter((user) => !term || user.name.toLowerCase().includes(term) || user.email.toLowerCase().includes(term))
    .map(sanitizeUser);

  return res.json({ users: results });
});

app.get('/api/users/all', authMiddleware, (req, res) => {
  return res.json({ users: state.users.map(sanitizeUser) });
});

// Managers can manage everyone else; assistant managers only field staff, so they can't lock out the manager or each other.
const FIELD_STAFF_ROLES = ['supervisor', 'driver', 'storekeeper', 'store_supervisor', 'laundry', 'laundry_manager'];
function canManageRole(actor, role) {
  return actor.role === 'manager' ? role !== 'manager' : FIELD_STAFF_ROLES.includes(role);
}

app.post('/api/users/staff', authMiddleware, requireManager, async (req, res) => {
  const { name, email, password, role } = req.body || {};
  const allowedRoles = [...FIELD_STAFF_ROLES, 'assistant_manager'];
  if (typeof name !== 'string' || typeof email !== 'string' || !name.trim() || !email.trim() || !password || !allowedRoles.includes(role)) {
    return res.status(400).json({ message: 'Name, email, password, and a valid staff role are required.' });
  }
  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ message: 'The temporary password must be at least 8 characters.' });
  }
  if (!canManageRole(req.currentUser, role)) {
    return res.status(403).json({ message: 'Only the manager can create assistant manager accounts.' });
  }
  if (state.users.some((user) => user.email.toLowerCase() === String(email).toLowerCase())) {
    return res.status(409).json({ message: 'A user with that email already exists.' });
  }
  const staffUser = {
    id: randomUUID(),
    name: name.trim(),
    email: email.trim().toLowerCase(),
    role,
    avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(name.trim())}&background=147d55&color=fff`,
    password: await bcrypt.hash(password, 10),
    active: true,
    status: 'offline',
    createdAt: new Date().toISOString()
  };
  state.users.push(staffUser);
  saveRow('users', staffUser);
  return res.status(201).json({ user: sanitizeUser(staffUser) });
});

app.patch('/api/users/:id/status', authMiddleware, requireManager, (req, res) => {
  const user = state.users.find((entry) => entry.id === req.params.id);
  if (!user) return res.status(404).json({ message: 'User not found.' });
  if (user.id === req.currentUser.id) return res.status(400).json({ message: 'You cannot deactivate your own account.' });
  if (!canManageRole(req.currentUser, user.role)) return res.status(403).json({ message: 'You cannot change this account.' });
  user.active = Boolean(req.body?.active);
  saveRow('users', user);
  if (!user.active) io.in(user.id).disconnectSockets(true);
  return res.json({ user: sanitizeUser(user) });
});

// Move an account to another role (e.g. a supervisor who now runs the store). Their past reports, points and messages stay;
// what they can see and do follows the new role from their next request. Nobody can make a manager or change themselves.
app.patch('/api/users/:id/role', authMiddleware, requireManager, (req, res) => {
  const user = state.users.find((entry) => entry.id === req.params.id);
  const role = req.body?.role;
  if (!user) return res.status(404).json({ message: 'User not found.' });
  if (user.id === req.currentUser.id) return res.status(400).json({ message: 'You cannot change your own role.' });
  if (![...FIELD_STAFF_ROLES, 'assistant_manager'].includes(role)) return res.status(400).json({ message: 'Choose a valid role.' });
  if (!canManageRole(req.currentUser, user.role) || !canManageRole(req.currentUser, role)) return res.status(403).json({ message: 'You cannot give this account that role.' });
  user.role = role;
  saveRow('users', user);
  return res.json({ user: sanitizeUser(user) });
});

app.post('/api/users/:id/reset-password', authMiddleware, requireManager, async (req, res) => {
  const user = state.users.find((entry) => entry.id === req.params.id);
  if (!user) return res.status(404).json({ message: 'User not found.' });
  if (!canManageRole(req.currentUser, user.role)) return res.status(403).json({ message: "You cannot reset this account's password." });
  const { resetLink } = issueResetLink(user, 24 * 60 * 60 * 1000);
  // A manager helping someone who is locked out: clear the lock so they can sign in as soon as they set a new password.
  loginFailures.delete(`account:${user.email.toLowerCase()}`);
  let emailed = false;
  try {
    emailed = await sendResetEmail(user, resetLink, '24 hours');
  } catch (error) {
    console.error('Password reset email failed:', error.message);
  }
  return res.json({ resetLink, emailed, message: emailed ? `Reset link emailed to ${user.email}.` : 'Reset link created.' });
});

app.get('/api/reports', authMiddleware, (req, res) => {
  const viewer = currentUser(req);
  const discussions = discussionIndex(req.user.id);
  const reports = state.reports
    .filter((report) => !report.voided)
    // Every supervisor sees every shift handover, so whoever comes on shift knows what is going on.
    .filter((report) => ['manager', 'assistant_manager'].includes(viewer?.role) || report.submittedBy === req.user.id || (report.type === 'handover' && (report.data?.receivedById === req.user.id || viewer?.role === 'supervisor')))
    .map((report) => ({
      ...report,
      data: withoutPhotos(report.data),
      submitter: sanitizeUser(state.users.find((user) => user.id === report.submittedBy) || {}),
      ...reportSummary(report),
      discussion: discussions.get(`report:${report.id}`) || null,
      noteCount: notes.count('report', report.id)
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return res.json({ reports });
});

// Full report including photos; the list endpoint above leaves photos out to keep it small.
app.get('/api/reports/:id', authMiddleware, (req, res) => {
  const viewer = currentUser(req);
  const report = state.reports.find((entry) => entry.id === req.params.id && !entry.voided);
  if (!canSeeReport(viewer, report)) return res.status(404).json({ message: 'Report not found.' });
  return res.json({ report: { ...report, data: withPhotos(report.data), submitter: sanitizeUser(state.users.find((user) => user.id === report.submittedBy) || {}), ...reportSummary(report), threshold: FLAG_THRESHOLDS[report.type] ?? 6, discussion: discussionIndex(req.user.id).get(`report:${report.id}`) || null, canManage: isManagerRole(viewer), canDelete: canDeleteReport(viewer, report), canEdit: canEditReport(viewer, report), editedByName: report.editedBy ? userName(report.editedBy) : null, noteCount: notes.count('report', report.id) } });
});

// The person a Shift Handover is handed to. Newer apps send their account id; older ones only a typed name,
// which is linked when it matches exactly one active colleague (full name, or a first name nobody else has).
// What a "Needs a manager" handover is about (the app offers the same list).
const MANAGER_TOPICS = ['Guest complaint', 'Maintenance or fault', 'Room not ready / VIP issue', 'Staff issue', 'Lost and found', 'Other'];

function handoverReceiver(data, submitterId) {
  const colleagues = state.users.filter((user) => user.active !== false && user.id !== submitterId);
  if (data.receivedById) return colleagues.find((user) => user.id === data.receivedById) || null;
  const typed = nameKey(data.receivedBy);
  if (!typed) return null;
  const exact = colleagues.filter((user) => nameKey(user.name) === typed);
  if (exact.length === 1) return exact[0];
  const first = colleagues.filter((user) => nameKey(user.name).split(/\s+/)[0] === typed.split(/\s+/)[0]);
  return first.length === 1 && typed.split(/\s+/).length === 1 ? first[0] : null;
}

// Type-specific checks and tidying for a new or edited report. Returns a message for the person, or null when it is fine.
// `submitter` is whoever filed the report (an edit by a manager keeps the original submitter).
function prepareReportData(type, data, submitter, { fiveItemReport = false, blockReport = false } = {}) {
  // Mattress rotation, upholstery and water drainage: see roomcare.js. A housekeeper's name takes the roster's spelling.
  const careProblem = prepareRoomCare(type, data, (name) => currentRoster().map((row) => row.name).find((rosterName) => nameKey(rosterName) === nameKey(name)) || null, { blockReport });
  if (careProblem) return careProblem;
  if (type === 'guest_interaction' && (!Array.isArray(data.entries) || !data.entries.length || data.entries.some((entry) => !String(entry?.hkName || '').trim()))) {
    return 'Add the housekeeper being assessed.';
  }
  if (type === 'inspection_rate') {
    const evaluated = state.users.find((user) => user.id === data.supervisorId && user.role === 'supervisor' && user.active !== false);
    if (!evaluated) return 'Choose the supervisor being evaluated.';
    data.supervisorName = evaluated.name;
    // Every room is out of 60, so all six items must be scored: an empty one used to count as 0 and was hidden on the report.
    // A report filed before Entrance Area existed can be edited without it: those rooms stay out of 50 with five items.
    const rooms = Array.isArray(data.entries) ? data.entries : [];
    if (!rooms.length) return 'Add at least one room.';
    for (const [index, room] of rooms.entries()) {
      const needed = fiveItemReport ? roomItems(room) : INSPECTION_ITEMS;
      const missing = needed.filter((item) => [undefined, null, ''].includes(room?.scores?.[item]));
      if (missing.length) return `${room?.room ? `Room ${room.room}` : `Room ${index + 1}`}: score ${missing.join(', ')}. All ${needed.length === 6 ? 'six' : 'five'} items are needed.`;
    }
  }
  if (type === 'handover') {
    if (data.receivedById && !handoverReceiver(data, submitter.id)) return 'Choose who is receiving the handover.';
    const receiver = handoverReceiver(data, submitter.id);
    if (receiver) { data.receivedById = receiver.id; data.receivedBy = receiver.name; } else delete data.receivedById;
    if (!String(data.handoverFrom || '').trim()) data.handoverFrom = submitter.name;
    data.needsManager = data.needsManager === true;
    if (data.needsManager) {
      // Older app versions put the manager's issue in Remarks; newer ones send a topic and a note of its own.
      data.managerNote = String(data.managerNote || '').trim().slice(0, 500) || String(data.notes || '').trim().slice(0, 500);
      if (!data.managerNote) return 'Say what the manager should look at.';
      data.managerTopic = MANAGER_TOPICS.includes(data.managerTopic) ? data.managerTopic : 'Other';
    } else { delete data.managerNote; delete data.managerTopic; }
  } else { delete data.receivedById; delete data.needsManager; }
  if (type === 'vehicle') {
    // A short remark beside each checklist item (why it is OK or Not OK). Older apps send none; that is fine.
    const remarks = isPlainObject(data.vehicleRemarks) ? data.vehicleRemarks : {};
    data.vehicleRemarks = Object.fromEntries(Object.entries(remarks).slice(0, 40).map(([item, text]) => [String(item).slice(0, 60), String(text ?? '').trim().slice(0, 300)]).filter(([, text]) => text));
  } else delete data.vehicleRemarks;
  return null;
}

// Alerts after a report is saved. `before` is the report as it was before an edit (null for a new report):
// an edit only alerts about what it adds — a new problem, a new handover receiver, a newly rated supervisor.
function announceReport(report, submitter, actorId, before = null) {
  const data = report.data;
  const summary = reportSummary(report);
  const label = REPORT_LABELS[report.type] || 'Report';
  const place = data.area || data.block || data.vehicleId || '';
  if (summary.flagged && !before?.flagged) {
    for (const manager of state.users.filter((user) => isManagerRole(user) && user.active !== false)) {
      notify(manager.id, { type: 'report_flagged', fromUserId: actorId, title: `Needs attention · ${label}`, body: report.type === 'handover' ? `${submitter.name} · ${data.managerTopic}: ${data.managerNote}` : report.type === 'vehicle' ? `${submitter.name}${place ? ` · ${place}` : ''} · Not OK: ${Object.keys(data.vehicle || {}).filter((item) => data.vehicle[item] === 'Not OK').map((item) => (data.vehicleRemarks?.[item] ? `${item} (${data.vehicleRemarks[item]})` : item)).join(', ')}`.slice(0, 240) : `${submitter.name}${summary.flaggedCount ? ` · ${summary.flaggedCount} flagged` : ''}${place ? ` · ${place}` : ''}`, link: { page: 'report', id: report.id } });
    }
  }
  if (report.type === 'handover' && data.receivedById && data.receivedById !== before?.receivedById) {
    const next = [['Emergency', data.emergencyRoomsReady], ['VIP', data.vipRooms], ['Repeaters', data.repeaterRooms], ['Late checkout', data.lateCheckoutRooms], ['Rooms to check', data.roomsToCheck], ['Turn-down', data.turndownRooms]].filter(([, value]) => String(value || '').trim()).map(([name, value]) => `${name}: ${String(value).trim()}`).join(' · ');
    notify(data.receivedById, { type: 'handover', fromUserId: actorId, title: 'Shift handover for you', body: `From ${submitter.name}${next ? ` · ${next}` : ''}`, link: { page: 'report', id: report.id } });
  }
  if (report.type === 'inspection_rate' && data.supervisorId && data.supervisorId !== before?.supervisorId) {
    notify(data.supervisorId, { type: 'inspected', fromUserId: actorId, title: 'You were inspected', body: `${submitter.name} · ${summary.itemCount} room${summary.itemCount === 1 ? '' : 's'}${place ? ` · ${place}` : ''} · average ${summary.average}/10`, link: { page: 'report', id: report.id } });
  }
}

app.post('/api/reports', authMiddleware, reportJson, (req, res) => {
  const { type, date, data } = req.body || {};
  if (!type || !date || !data) return res.status(400).json({ message: 'Report type, date and data are required.' });
  const problem = reportProblem(date, data);
  if (problem) return res.status(400).json({ message: problem });
  const submitter = currentUser(req);
  if (!roleReportTypes[submitter?.role]?.includes(type)) {
    return res.status(403).json({ message: 'Your role cannot submit this report type.' });
  }
  const dataProblem = prepareReportData(type, data, submitter);
  if (dataProblem) return res.status(400).json({ message: dataProblem });
  storeReportPhotos(data);
  const report = {
    id: randomUUID(), type, date, data, submittedBy: req.user.id,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), hodSignature: null
  };
  state.reports.push(report);
  saveRow('reports', report);
  announceReport(report, submitter, req.user.id);
  return res.status(201).json({ report: { ...report, data: withoutPhotos(report.data), ...reportSummary(report) } });
});

// Reject malformed reports before they are stored: one bad row would otherwise break the report and goals pages for everyone.
const REPORT_LINE_LIMIT = 200;
const REPORT_BACKDATE_DAYS = 7;
const MAX_PHOTO_CHARS = 3 * 1024 * 1024; // ~2.2 MB picture once decoded
const MAX_REPORT_TEXT_CHARS = 512 * 1024;
// YYYY-MM-DD in the hotel's time zone, offset by whole days.
const dateInAppZone = (offsetDays) => new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + offsetDays * 86400000));
function reportProblem(date, data, { checkDate = true } = {}) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return 'Choose a valid report date.';
  // Up to a week back for late paperwork, never ahead (one day of slack for phones on another clock), so points can't be stockpiled.
  // ALLOW_ANY_REPORT_DATE=1 switches this off, e.g. while importing old paper reports or in automated tests.
  const today = dateInAppZone(0);
  if (checkDate && !process.env.ALLOW_ANY_REPORT_DATE && date > dateInAppZone(1)) return 'A report cannot be dated in the future.';
  if (checkDate && !process.env.ALLOW_ANY_REPORT_DATE && date < dateInAppZone(-REPORT_BACKDATE_DAYS)) return `Reports can only be dated up to ${REPORT_BACKDATE_DAYS} days back (earliest ${dateInAppZone(-REPORT_BACKDATE_DAYS)}, today is ${today}).`;
  if (!isPlainObject(data)) return 'The report is missing its details.';
  for (const key of ['entries', 'trolleys', 'pantries']) {
    const lines = data[key];
    if (lines === undefined) continue;
    if (!Array.isArray(lines)) return 'Some lines in this report are not valid. Reload the page and try again.';
    if (lines.length > REPORT_LINE_LIMIT) return `A report can have at most ${REPORT_LINE_LIMIT} lines.`;
    if (lines.some((line) => !isPlainObject(line) || (line.scores !== undefined && !isPlainObject(line.scores)))) return 'Some lines in this report are not valid. Reload the page and try again.';
    // Every score is 0-10 (blank = not scored); one stray 85 would distort points, averages and goals for the whole year.
    const outOfRange = lines.some((line) => Object.values(line.scores || {}).some((value) => value !== '' && value !== null && value !== undefined && !(Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 10)));
    if (outOfRange) return 'Scores must be between 0 and 10. Check the boxes and try again.';
  }
  // A photo is a picture taken in the app, never a link: a web address would make every viewer's browser contact that site.
  const badPhoto = ['entries', 'trolleys', 'pantries'].some((key) => (Array.isArray(data[key]) ? data[key] : []).some((line) => line.photo !== undefined && line.photo !== null && line.photo !== '' && !(typeof line.photo === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(line.photo))));
  if (badPhoto) return 'One of the photos is not a valid picture. Remove it and add it again.';
  // The app shrinks photos to about 200-400 KB; a much bigger one wasn't taken through the app.
  const hugePhoto = ['entries', 'trolleys', 'pantries'].some((key) => (Array.isArray(data[key]) ? data[key] : []).some((line) => typeof line.photo === 'string' && line.photo.length > MAX_PHOTO_CHARS));
  if (hugePhoto) return 'One of the photos is too large. Remove it and take it again in the app.';
  // Everything except photos is short text and scores; a full 200-line inspection is well under this. Reports stay in
  // memory and in every backup, so nobody can bloat them with extra fields.
  if (JSON.stringify(withoutPhotos(data)).length > MAX_REPORT_TEXT_CHARS) return 'This report has too much text. Shorten the remarks and try again.';
  if (data.vehicle !== undefined && !isPlainObject(data.vehicle)) return 'The vehicle checklist is not valid.';
  return null;
}

const profilePeriod = (req) => (req.query.period === 'all' ? 'all' : 'year');
const currentRoster = () => state.goals.find((entry) => entry.id === 'current').hkProgress;

// Names only, for the "HK name" suggestions on report forms (supervisors fill those but can't open Goals).
// Support plan on profiles: what managers did to help someone who needs attention, and how it turned out. See support.js.
const support = registerSupport(app, { database, authMiddleware, requireManager, userName: (id) => userName(id), today: () => dateInAppZone(0) });
// Training suggestions: problems that repeat in inspection remarks, counted across the team (see training.js).
// Housekeepers: remarks supervisors write on their rooms, trolleys, pantries and guest checks. Supervisors: remarks
// managers write on Inspection Rate Program rooms.
const TRAINING_HK_TYPES = ['quality', 'neglected', 'trolley_pantry', 'guest_interaction'];
function trainingRemarks(audience, since, until) {
  const out = [];
  for (const report of state.reports) {
    if (report.voided || String(report.date) < since || String(report.date) > until) continue;
    if (audience === 'hk' && TRAINING_HK_TYPES.includes(report.type)) {
      for (const line of profileLines(report)) {
        const text = String(line.entry?.remarks || '').trim();
        if (!text) continue;
        const name = String(line.entry?.hkName || '').trim() || 'No name given';
        out.push({ text, date: report.date, personKey: nameKey(name), personName: name, ref: name, place: line.place || report.data?.block || report.data?.area || '', type: report.type, by: userName(report.submittedBy), reportId: report.id, line: { list: line.list, index: line.index } });
      }
    } else if (audience === 'sup' && report.type === 'inspection_rate') {
      const list = Array.isArray(report.data?.entries) ? report.data.entries : [];
      list.forEach((entry, index) => {
        const text = String(entry?.remarks || '').trim();
        if (!text) return;
        const id = report.data?.supervisorId || '';
        const name = report.data?.supervisorName || userName(id);
        out.push({ text, date: report.date, personKey: id || nameKey(name), personName: name, ref: id || name, place: entry.room ? `Room ${entry.room}` : '', type: report.type, by: userName(report.submittedBy), reportId: report.id, line: { list: 'entries', index } });
      });
    }
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}
registerTraining(app, {
  database, authMiddleware, requireManager, support, today: () => dateInAppZone(0),
  users: () => state.users,
  notify: (userId, notification) => notify(userId, notification),
  hour: () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: APP_TIMEZONE, hour: '2-digit', hourCycle: 'h23' }).format(new Date())),
  reminderCheckMs: Number(process.env.TRAINING_REMINDER_CHECK_MS) || 5 * 60 * 1000,
  reminderFromHour: process.env.TRAINING_REMINDER_FROM_HOUR === undefined ? 7 : Number(process.env.TRAINING_REMINDER_FROM_HOUR),
  remarks: trainingRemarks,
  people: (audience) => (audience === 'hk' ? currentRoster().map((row) => row.name) : activeSupervisors().map((user) => user.name))
});

// Notes for the manager on a report or task, written by whoever can open it. See notes.js.
const notes = registerNotes(app, {
  database,
  authMiddleware,
  who: (req) => currentUser(req),
  findItem: (kind, id) => (kind === 'report' ? state.reports : state.tasks).find((item) => item.id === id),
  canSee: (user, kind, item) => (kind === 'report' ? canSeeReport(user, item) : canSeeTask(user, item)),
  describe: (kind, item) => (kind === 'report' ? `${REPORT_LABELS[item.type] || 'Report'} · ${item.date}` : `Task: ${item.title}`),
  managers: () => state.users.filter((user) => isManagerRole(user) && user.active !== false),
  notify: (userId, notification) => notify(userId, notification),
  userName: (id) => userName(id),
  isManagerRole: (user) => isManagerRole(user)
});

// Room care trackers (mattress rotation, upholstery, water drainage): which rooms are due. See roomcare.js.
registerRoomCare(app, { authMiddleware, who: (req) => currentUser(req), reports: () => state.reports, userName: (id) => userName(id), today: () => dateInAppZone(0) });

// Housekeeping store (items, day sheets, occupancy, budgets, consumption reports): see store.js. Hidden until
// STORE_ENABLED=true is set (Railway variable on the API): its data is kept, but the app shows nothing of it.
registerStore(app, { database, authMiddleware, findUser: (id) => state.users.find((user) => user.id === id), today: () => dateInAppZone(0), enabled: process.env.STORE_ENABLED === 'true' });

// Store availability (what the store has on the shelf, for supervisors): see availability.js. Separate from the Store
// above and always on.
registerAvailability(app, { database, authMiddleware, findUser: (id) => state.users.find((user) => user.id === id), users: () => state.users, notify: (userId, notification) => notify(userId, notification), broadcast: () => io.emit('availability:changed') });

// Guest laundry (bags from the room to the laundry and back, laundry shift handovers, reminders): see laundry.js.
const minutesEnv = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) * 60 * 1000 : fallback);
registerLaundry(app, {
  database, authMiddleware,
  users: () => state.users,
  findUser: (id) => state.users.find((user) => user.id === id),
  notify: (userId, notification) => notify(userId, notification),
  clearNotifications: (userId, matches) => markNotificationsRead(userId, matches),
  quiet: (user) => inQuietHours(notifySettings(user)),
  broadcast: () => io.emit('laundry:changed'),
  reminderMs: { express: minutesEnv('LAUNDRY_EXPRESS_REMINDER_MINUTES', 10 * 60 * 1000), standard: minutesEnv('LAUNDRY_STANDARD_REMINDER_MINUTES', 60 * 60 * 1000) },
  checkMs: Number(process.env.LAUNDRY_REMINDER_CHECK_MS) || 60 * 1000
});

app.get('/api/hk-roster', authMiddleware, (req, res) => {
  return res.json({ names: currentRoster().map((row) => row.name) });
});

app.get('/api/hk-profiles', authMiddleware, requireManager, (req, res) => {
  const period = profilePeriod(req);
  const built = buildProfiles(period);
  const profiles = currentRoster().map(({ name }) => {
    const profile = profileFor(name, built);
    return { name, rooms: profile.rooms, average: profile.average, lastInspected: profile.lastInspected, strength: profile.strengths[0] || null, weakness: profile.weaknesses[0] || null };
  });
  return res.json({ period, profiles, rules: { minScores: PROFILE_MIN_SCORES, strengthAt: STRENGTH_AT, weaknessBelow: WEAKNESS_BELOW } });
});

app.get('/api/hk-profiles/:name', authMiddleware, requireManager, (req, res) => {
  const period = profilePeriod(req);
  const name = String(req.params.name || '').trim();
  const goals = goalsResponse();
  const progress = goals.hkProgress.find((row) => nameKey(row.name) === nameKey(name));
  const points = goals.hkPoints.find((row) => nameKey(row.name) === nameKey(name));
  return res.json({
    period,
    profile: { ...profileFor(name, buildProfiles(period)), onRoster: Boolean(progress), progress: progress?.scores || null, interaction: progress?.interaction || null, points: { categories: points?.categories || null, met: points?.met || 0, targets: goals.targets.hk, deadline: goals.targets.deadline } },
    rules: { minScores: PROFILE_MIN_SCORES, strengthAt: STRENGTH_AT, weaknessBelow: WEAKNESS_BELOW }
  });
});

// ---------- Supervisor profiles ----------
// How managers rate each supervisor (Inspection Rate Program: five items per room out of 10, so a room is out of 50),
// plus the supervisor's own reports and tasks. Strength/weakness rules are the same as for housekeeper profiles.
// Six items of 10, so a room is out of 60 and passes at 36 (an average of 6). Entrance Area was added on 2026-11-05;
// rooms filed before then have five items, are out of 50 and pass at 30. Each room is judged on its own items, and
// averages put every room on the 60 scale (30/50 counts as 36/60), so old and new rooms compare fairly.
const INSPECTION_ITEMS = ['Bathroom', 'Bedroom', 'Balcony', 'Maintenance', 'Presentation Room', 'Entrance Area'];
const IRP_SCALE = INSPECTION_ITEMS.length * 10;
const roomItems = (entry) => (entry?.scores && Object.prototype.hasOwnProperty.call(entry.scores, 'Entrance Area') ? INSPECTION_ITEMS : INSPECTION_ITEMS.slice(0, 5));
const roomOutOf = (entry) => roomItems(entry).length * 10;
const roomPassMark = (entry) => FLAG_THRESHOLDS.inspection_rate * roomItems(entry).length;
// A room's total on the 60 scale, for averages and for comparing with the pass mark (36/60).
const roomOn60 = (entry) => (sum(scoreValues(entry)) / roomOutOf(entry)) * IRP_SCALE;
const IRP_PASS_MARK = FLAG_THRESHOLDS.inspection_rate * INSPECTION_ITEMS.length;
const activeSupervisors = () => state.users.filter((user) => user.role === 'supervisor' && user.active !== false);
const periodStart = (period) => (period === 'all' ? '' : goalPeriod().start);

function buildSupervisorProfile(supervisor, period, points) {
  const inPeriod = (report) => inProfilePeriod(report, period);
  const byDate = (a, b) => String(a.date).localeCompare(String(b.date)) || String(a.createdAt).localeCompare(String(b.createdAt));
  // Ratings from managers, with every supervisor's scores kept as the team comparison.
  const items = new Map(INSPECTION_ITEMS.map((label) => [label, { mine: [], team: [] }]));
  const rooms = [];
  for (const report of state.reports.filter((entry) => entry.type === 'inspection_rate' && inPeriod(entry)).sort(byDate)) {
    const mine = report.data?.supervisorId === supervisor.id;
    for (const entry of reportLines(report, 'entries')) {
      const values = scoreValues(entry);
      if (!values.length) continue;
      for (const label of INSPECTION_ITEMS) {
        const value = itemScore(entry, label);
        if (value === null) continue;
        items.get(label).team.push(value);
        if (mine) items.get(label).mine.push(value);
      }
      if (mine) rooms.push({ reportId: report.id, date: report.date, room: entry.room || '', area: report.data?.area || '', total: sum(values), outOf: roomOutOf(entry), on60: roomOn60(entry), average: round1(average(values)), remarks: entry.remarks || '', inspectedBy: userName(report.submittedBy) });
    }
  }
  const itemRows = INSPECTION_ITEMS.map((label) => ({ label, average: round1(average(items.get(label).mine)), count: items.get(label).mine.length, team: round1(average(items.get(label).team)) })).filter((item) => item.count);
  const rated = itemRows.filter((item) => item.count >= PROFILE_MIN_SCORES);
  const months = new Map();
  for (const room of rooms) {
    const month = String(room.date).slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(room.average);
  }
  // Their own work: reports they filed and the scores they give housekeepers, against all supervisors.
  const own = state.reports.filter((report) => report.submittedBy === supervisor.id && inPeriod(report)).sort(byDate);
  const reportCounts = {};
  for (const report of own) reportCounts[report.type] = (reportCounts[report.type] || 0) + 1;
  const scoresGiven = (list) => list.filter((report) => HK_POINT_TYPES.includes(report.type)).flatMap((report) => scoredEntries(report)).map(scoreValues).filter((values) => values.length).map(average);
  const given = scoresGiven(own);
  const supervisorIds = new Set(state.users.filter((user) => user.role === 'supervisor').map((user) => user.id));
  const teamGiven = scoresGiven(state.reports.filter((report) => supervisorIds.has(report.submittedBy) && inPeriod(report)));
  const housekeepers = new Set(own.filter((report) => HK_POINT_TYPES.includes(report.type) || report.type === 'guest_interaction').flatMap((report) => scoredEntries(report)).map((entry) => nameKey(entry.hkName)).filter(Boolean));
  // Tasks sent to them in the period.
  const today = appToday();
  const tasks = state.tasks.filter((task) => !task.voided && task.assignedTo === supervisor.id && String(task.createdAt || '').slice(0, 10) >= periodStart(period));
  const completed = tasks.filter((task) => task.status === 'completed');
  return {
    id: supervisor.id,
    name: supervisor.name,
    points: { points: points?.points || 0, target: POINTS_TARGET.supervisor, deadline: goalPeriod().end },
    rooms: rooms.length,
    roomAverage: rooms.length ? round1(average(rooms.map((room) => room.on60))) : null,
    average: round1(average(rooms.map((room) => room.average))),
    lastInspected: rooms.at(-1)?.date || null,
    strengths: rated.filter((item) => item.average >= STRENGTH_AT).sort((a, b) => b.average - a.average || b.count - a.count).slice(0, 3),
    weaknesses: rated.filter((item) => item.average < WEAKNESS_BELOW).sort((a, b) => a.average - b.average || b.count - a.count).slice(0, 3),
    items: itemRows,
    trend: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, values]) => ({ month, average: round1(average(values)), rooms: values.length })),
    recent: [...rooms].reverse().slice(0, 10),
    flagged: rooms.filter((room) => room.average < FLAG_THRESHOLDS.inspection_rate).length,
    work: {
      reports: own.length,
      lastReport: own.at(-1)?.date || null,
      byType: Object.entries(reportCounts).map(([type, count]) => ({ type, label: REPORT_LABELS[type] || type, count })).sort((a, b) => b.count - a.count),
      roomsScored: given.length,
      housekeepers: housekeepers.size,
      averageGiven: round1(average(given)),
      teamAverageGiven: round1(average(teamGiven))
    },
    tasks: {
      total: tasks.length,
      open: tasks.length - completed.length,
      completed: completed.length,
      overdue: tasks.filter((task) => task.status !== 'completed' && task.dueDate && task.dueDate < today).length,
      onTime: completed.filter((task) => task.dueDate && String(task.completedAt || '').slice(0, 10) <= task.dueDate).length,
      withDueDate: completed.filter((task) => task.dueDate).length
    }
  };
}

app.get('/api/supervisor-profiles', authMiddleware, requireManager, (req, res) => {
  const period = profilePeriod(req);
  const points = supervisorPoints(goalPeriod());
  const profiles = activeSupervisors().map((supervisor) => {
    const profile = buildSupervisorProfile(supervisor, period, points.find((row) => row.id === supervisor.id));
    return { id: profile.id, name: profile.name, points: profile.points.points, rooms: profile.rooms, roomAverage: profile.roomAverage, lastInspected: profile.lastInspected, strength: profile.strengths[0] || null, weakness: profile.weaknesses[0] || null, reports: profile.work.reports, openTasks: profile.tasks.open };
  });
  return res.json({ period, profiles, target: POINTS_TARGET.supervisor, rules: { minScores: PROFILE_MIN_SCORES, strengthAt: STRENGTH_AT, weaknessBelow: WEAKNESS_BELOW } });
});

app.get('/api/supervisor-profiles/:id', authMiddleware, requireManager, (req, res) => {
  const supervisor = state.users.find((user) => user.id === req.params.id && user.role === 'supervisor');
  if (!supervisor) return res.status(404).json({ message: 'Supervisor not found.' });
  const period = profilePeriod(req);
  const points = supervisorPoints(goalPeriod()).find((row) => row.id === supervisor.id);
  return res.json({ period, profile: { ...buildSupervisorProfile(supervisor, period, points), active: supervisor.active !== false }, rules: { minScores: PROFILE_MIN_SCORES, strengthAt: STRENGTH_AT, weaknessBelow: WEAKNESS_BELOW } });
});

// Overview "Housekeeper performance": who is doing well and who needs support over the last 30 days.
// A room counts its average score (out of 10), as for HK points. One inspected room is enough to be listed:
// inspections rotate week by week, and a bad day should be spotted early so someone can talk to them. The thresholds match
// One line splits them, so every inspected housekeeper is on a list: 7 and above is doing well, under 7 needs support.
// The line applies to the overall average and to each area on its own (rooms, guest interaction).
const PERFORMANCE_DAYS = 30;
const PERFORMANCE_SPLIT = WEAKNESS_BELOW;
const PERFORMANCE_MIN_ROOMS = 1;
// ?from=YYYY-MM-DD&to=YYYY-MM-DD looks back at any past period (e.g. last week or last month); without them it is the
// last 30 days up to today.
const PERFORMANCE_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
app.get('/api/hk-performance', authMiddleware, requireManager, (req, res) => {
  const { from, to } = req.query;
  if ((from !== undefined && !PERFORMANCE_DATE.test(String(from))) || (to !== undefined && !PERFORMANCE_DATE.test(String(to))) || (from && to && String(from) > String(to))) return res.status(400).json({ message: 'Choose a valid period.' });
  const since = from ? String(from) : dateInAppZone(-(PERFORMANCE_DAYS - 1));
  const until = to ? String(to) : dateInAppZone(0);
  const roster = new Map(currentRoster().map(({ name }) => [nameKey(name), name]));
  const people = new Map();
  for (const report of state.reports) {
    // Guest Interaction Checks count too: each check is one more score in the housekeeper's average.
    if (report.voided || ![...HK_POINT_TYPES, 'guest_interaction'].includes(report.type) || String(report.date) < since || String(report.date) > until) continue;
    for (const line of profileLines(report)) {
      const key = nameKey(line.entry?.hkName);
      const values = scoreValues(line.entry);
      if (!roster.has(key) || !values.length) continue;
      const person = people.get(key) || { name: roster.get(key), rooms: 0, checks: 0, total: 0, roomTotal: 0, guestTotal: 0, lastInspected: '', items: new Map() };
      const lineAverage = sum(values) / values.length;
      if (report.type === 'guest_interaction') { person.checks += 1; person.guestTotal += lineAverage; } else { person.rooms += 1; person.roomTotal += lineAverage; }
      person.total += lineAverage;
      if (String(report.date) > person.lastInspected) person.lastInspected = String(report.date);
      for (const item of Object.keys(line.entry.scores || {})) {
        const value = itemScore(line.entry, item);
        if (value === null) continue;
        const label = line.prefix + item;
        person.items.set(label, [...(person.items.get(label) || []), value]);
      }
      people.set(key, person);
    }
  }
  const ranked = [...people.values()].filter((person) => person.rooms + person.checks >= PERFORMANCE_MIN_ROOMS).map((person) => {
    // The weakest item tells the supervisor what to coach.
    const weakest = [...person.items.entries()].map(([label, values]) => ({ label, average: round1(average(values)) })).sort((a, b) => a.average - b.average)[0] || null;
    // Rooms and guest interaction are judged apart as well: good rooms must not hide a low guest check (or the other way
    // round), so an area under the line puts the housekeeper on "needs support" even when the overall average is 7+.
    const roomAverage = person.rooms ? round1(person.roomTotal / person.rooms) : null;
    const guestAverage = person.checks ? round1(person.guestTotal / person.checks) : null;
    const below = [['Rooms', roomAverage], ['Guest interaction', guestAverage]].filter(([, value]) => value !== null && value < PERFORMANCE_SPLIT).map(([label, value]) => ({ label, average: value }));
    const overall = round1(person.total / (person.rooms + person.checks));
    return { name: person.name, rooms: person.rooms, checks: person.checks, average: overall, roomAverage, guestAverage, below, needsSupport: overall < PERFORMANCE_SPLIT || below.length > 0, lastInspected: person.lastInspected, weakest };
  });
  const lowest = (row) => Math.min(row.average, ...row.below.map((area) => area.average));
  return res.json({
    days: PERFORMANCE_DAYS, since, until, minRooms: PERFORMANCE_MIN_ROOMS, goodAt: PERFORMANCE_SPLIT, supportBelow: PERFORMANCE_SPLIT,
    inspected: people.size, ranked: ranked.length,
    supervisors: supervisorPerformance(since, until),
    top: ranked.filter((row) => !row.needsSupport).sort((a, b) => b.average - a.average || b.rooms - a.rooms),
    support: ranked.filter((row) => row.needsSupport).sort((a, b) => lowest(a) - lowest(b) || a.average - b.average || b.rooms - a.rooms)
  });
});

// Overview "Supervisor performance": the same, for supervisors, from the Inspection Rate Program (managers inspecting a
// supervisor's rooms) over the last 30 days. A room is out of 60 (six items of 10; older five-item rooms count on the same
// scale). The line is the IRP pass mark (36/60, an average of 6): an average of 36/60 or more is doing well, under it
// needs support, so every inspected supervisor is on one list. A room under its pass mark has failed.
// Supervisors with no inspected room in the period are listed, so a manager can go and inspect them.
function supervisorPerformance(since, until = dateInAppZone(0)) {
  const supervisors = activeSupervisors();
  const passAt = IRP_PASS_MARK;
  const people = new Map();
  for (const report of state.reports) {
    if (report.voided || report.type !== 'inspection_rate' || String(report.date) < since || String(report.date) > until) continue;
    const supervisor = supervisors.find((user) => user.id === report.data?.supervisorId);
    if (!supervisor) continue;
    for (const entry of reportLines(report, 'entries')) {
      const values = scoreValues(entry);
      if (!values.length) continue;
      const person = people.get(supervisor.id) || { id: supervisor.id, name: supervisor.name, rooms: 0, total: 0, failed: 0, lastInspected: '', items: new Map() };
      // The room's total on the 60 scale, as on Goals & points: an item left unscored adds nothing.
      person.rooms += 1;
      person.total += roomOn60(entry);
      if (sum(values) < roomPassMark(entry)) person.failed += 1;
      if (String(report.date) > person.lastInspected) person.lastInspected = String(report.date);
      for (const item of INSPECTION_ITEMS) {
        const value = itemScore(entry, item);
        if (value !== null) person.items.set(item, [...(person.items.get(item) || []), value]);
      }
      people.set(supervisor.id, person);
    }
  }
  const ranked = [...people.values()].map((person) => {
    const weakest = [...person.items.entries()].map(([label, values]) => ({ label, average: round1(average(values)) })).sort((a, b) => a.average - b.average)[0] || null;
    const mean = person.total / person.rooms;
    return { id: person.id, name: person.name, rooms: person.rooms, failed: person.failed, average: round1(mean / INSPECTION_ITEMS.length), roomAverage: round1(mean), lastInspected: person.lastInspected, weakest };
  });
  return {
    inspected: ranked.length,
    total: supervisors.length,
    passAt,
    top: ranked.filter((row) => row.roomAverage >= passAt).sort((a, b) => b.roomAverage - a.roomAverage || b.rooms - a.rooms),
    support: ranked.filter((row) => row.roomAverage < passAt).sort((a, b) => a.roomAverage - b.roomAverage || b.rooms - a.rooms),
    notInspected: supervisors.filter((user) => !people.has(user.id)).map((user) => ({ id: user.id, name: user.name })).sort((a, b) => a.name.localeCompare(b.name))
  };
}

// ?year=2026 shows the goals year that started 1 October 2026; anything else shows the current year.
app.get('/api/goals', authMiddleware, requireManager, (req, res) => {
  const year = Number(req.query.year);
  return res.json({ goals: goalsResponse(goalYears().includes(year) ? goalPeriod(year) : goalPeriod()) });
});

// ReviewPro guest ratings: one update = the date the manager read ReviewPro and the % for any of the four categories.
const ratingPercent = (value) => (value === '' || value === null || value === undefined ? null : Number(value));
app.post('/api/goals/guest-ratings', authMiddleware, requireManager, (req, res) => {
  const goals = state.goals.find((entry) => entry.id === 'current');
  const date = String(req.body?.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return res.status(400).json({ message: 'Choose the date you read ReviewPro.' });
  if (date > dateInAppZone(0)) return res.status(400).json({ message: "The date can't be in the future." });
  const scores = {};
  for (const goal of goals.smartGoals) {
    const value = ratingPercent(req.body?.scores?.[goal.key]);
    if (value === null) continue;
    if (!Number.isFinite(value) || value < 0 || value > 100) return res.status(400).json({ message: `${goal.label}: enter a % from 0 to 100.` });
    scores[goal.key] = Math.round(value * 10) / 10;
  }
  if (!Object.keys(scores).length) return res.status(400).json({ message: 'Enter the ReviewPro % for at least one category.' });
  if (goals.guestRatings.length >= GUEST_RATING_MAX_ENTRIES) return res.status(400).json({ message: 'Too many ReviewPro updates are saved. Delete some old ones first.' });
  goals.guestRatings.push({ id: randomUUID(), date, scores, note: String(req.body?.note || '').trim().slice(0, 200), byId: req.currentUser.id, by: req.currentUser.name, at: new Date().toISOString() });
  saveRow('goals', goals);
  return res.status(201).json({ goals: goalsResponse() });
});
app.delete('/api/goals/guest-ratings/:id', authMiddleware, requireManager, (req, res) => {
  const goals = state.goals.find((entry) => entry.id === 'current');
  const index = goals.guestRatings.findIndex((entry) => entry.id === req.params.id);
  if (index < 0) return res.status(404).json({ message: 'That update was not found.' });
  goals.guestRatings.splice(index, 1);
  saveRow('goals', goals);
  return res.json({ goals: goalsResponse() });
});

// Saves SMART targets and roster names only; every score is calculated on read.
app.put('/api/goals', authMiddleware, requireManager, (req, res) => {
  const goals = state.goals.find((entry) => entry.id === 'current');
  for (const [section, clean] of Object.entries(GOALS_SHAPE)) {
    if (req.body?.[section] === undefined) continue;
    if (!Array.isArray(req.body[section])) return res.status(400).json({ message: `${section} must be a list.` });
    if (section !== 'smartGoals') {
      const names = req.body[section].map((row) => cleanName(row?.name));
      if (names.some((name) => !name)) return res.status(400).json({ message: 'Every person needs a name.' });
      const repeated = names.find((name, index) => names.findIndex((other) => nameKey(other) === nameKey(name)) !== index);
      if (repeated) return res.status(400).json({ message: `"${repeated}" is listed twice.` });
    }
    goals[section] = clean(req.body[section], goals);
  }
  // Renaming someone on the roster can also rename them in past reports, so their history stays in one profile.
  let renamedLines = 0;
  const renames = Array.isArray(req.body?.renames) ? req.body.renames.slice(0, 50) : [];
  for (const rename of renames) {
    const fromKey = nameKey(rename?.from);
    const to = cleanName(rename?.to);
    if (!fromKey || !to || fromKey === nameKey(to) || !goals.hkProgress.some((row) => nameKey(row.name) === nameKey(to))) continue;
    support.renameHousekeeper(rename.from, to);
    for (const report of state.reports) {
      let changed = false;
      for (const list of ['entries', 'trolleys', 'pantries']) {
        for (const entry of Array.isArray(report.data?.[list]) ? report.data[list] : []) {
          if (entry && nameKey(entry.hkName) === fromKey) {
            entry.hkName = to;
            changed = true;
            renamedLines += 1;
          }
        }
      }
      if (changed) {
        report.updatedAt = new Date().toISOString();
        saveRow('reports', report);
      }
    }
  }
  goals.updatedAt = new Date().toISOString();
  goals.updatedBy = req.currentUser.name;
  saveRow('goals', goals);
  return res.json({ goals: goalsResponse(), renamedLines });
});

// Deleting hides a report everywhere (lists, goals, points, profiles) but keeps it in the database and backups,
// marked with who deleted it and when, so a mistake can be undone and nothing disappears without a trace.
// Managers can delete any report; the person who filed it can delete it until a manager signs it off.
// Editing follows the same rule as deleting: the submitter until sign-off, managers always.
const canEditReport = (user, report) => Boolean(user && report && !report.voided && (isManagerRole(user) || (report.submittedBy === user.id && !report.hodSignedAt)));
app.put('/api/reports/:id', authMiddleware, reportJson, (req, res) => {
  const editor = currentUser(req);
  const report = state.reports.find((entry) => entry.id === req.params.id && !entry.voided);
  if (!canSeeReport(editor, report)) return res.status(404).json({ message: 'Report not found.' });
  if (!canEditReport(editor, report)) return res.status(403).json({ message: 'This report has been signed off. Ask a manager to change it.' });
  const data = req.body?.data;
  const problem = reportProblem(report.date, data, { checkDate: false });
  if (problem) return res.status(400).json({ message: problem });
  const submitter = state.users.find((user) => user.id === report.submittedBy) || editor;
  const fiveItemReport = report.type === 'inspection_rate' && !reportLines(report, 'entries').some((entry) => roomItems(entry).length === INSPECTION_ITEMS.length);
  const blockReport = report.type === 'drainage' && reportLines(report, 'entries').some((entry) => entry.block && !entry.room);
  const dataProblem = prepareReportData(report.type, data, submitter, { fiveItemReport, blockReport });
  if (dataProblem) return res.status(400).json({ message: dataProblem });
  const before = { flagged: reportSummary(report).flagged, receivedById: report.data?.receivedById, supervisorId: report.data?.supervisorId };
  storeReportPhotos(data);
  const now = new Date().toISOString();
  report.data = data;
  report.updatedAt = now;
  report.editedAt = now;
  report.editedBy = editor.id;
  report.edits = [...(Array.isArray(report.edits) ? report.edits : []), { at: now, by: editor.id }].slice(-50);
  saveRow('reports', report);
  announceReport(report, submitter, editor.id, before);
  return res.json({ report: { ...report, data: withoutPhotos(report.data), ...reportSummary(report) } });
});

const canDeleteReport = (user, report) => Boolean(user && report && !report.voided && (isManagerRole(user) || (report.submittedBy === user.id && !report.hodSignedAt)));
app.delete('/api/reports/:id', authMiddleware, (req, res) => {
  const viewer = currentUser(req);
  const report = state.reports.find((entry) => entry.id === req.params.id && !entry.voided);
  if (!canSeeReport(viewer, report)) return res.status(404).json({ message: 'Report not found.' });
  if (!canDeleteReport(viewer, report)) return res.status(403).json({ message: report.hodSignedAt ? 'This report has been signed off. Ask a manager to delete it.' : 'You can only delete your own reports.' });
  report.voided = true;
  report.voidedAt = new Date().toISOString();
  report.voidedBy = viewer.id;
  report.updatedAt = report.voidedAt;
  saveRow('reports', report);
  return res.json({ deleted: true });
});

app.post('/api/reports/:id/sign', authMiddleware, requireManager, (req, res) => {
  const report = state.reports.find((entry) => entry.id === req.params.id && !entry.voided);
  if (!report) return res.status(404).json({ message: 'Report not found.' });
  const firstSignature = !report.hodSignedAt;
  report.hodSignature = req.currentUser.name;
  report.hodSignedAt = new Date().toISOString();
  report.updatedAt = new Date().toISOString();
  saveRow('reports', report);
  if (firstSignature) notify(report.submittedBy, { type: 'report_signed', fromUserId: req.user.id, title: `${REPORT_LABELS[report.type] || 'Report'} signed off`, body: `by ${req.currentUser.name} · ${report.date}`, link: { page: 'report', id: report.id } });
  return res.json({ report: { ...report, data: withoutPhotos(report.data) } });
});

app.get('/api/tasks', authMiddleware, (req, res) => {
  const discussions = discussionIndex(req.user.id);
  const viewer = currentUser(req);
  const tasks = state.tasks.filter((task) => canUpdateTask(viewer, task))
    .map((task) => ({ ...task, discussion: discussions.get(`task:${task.id}`) || null, noteCount: notes.count('task', task.id) }));
  return res.json({ tasks });
});

app.get('/api/tasks/:id', authMiddleware, (req, res) => {
  const viewer = currentUser(req);
  const task = state.tasks.find((entry) => entry.id === req.params.id);
  if (!canSeeTask(viewer, task)) return res.status(404).json({ message: 'Task not found.' });
  const nameOf = (id) => state.users.find((user) => user.id === id)?.name || null;
  return res.json({ task: { ...task, assigneeName: nameOf(task.assignedTo), assignedByName: nameOf(task.assignedBy), discussion: discussionIndex(req.user.id).get(`task:${task.id}`) || null, canUpdate: canUpdateTask(viewer, task), canDelete: isManagerRole(viewer), noteCount: notes.count('task', task.id) } });
});

// The choices the app's task form offers; anything else would break sorting and the priority badges.
const TASK_PRIORITIES = ['low', 'medium', 'urgent'];
const TASK_TEXT_LIMIT = 200;

app.post('/api/tasks', authMiddleware, requireManager, (req, res) => {
  const { title, location, assignedTo, priority = 'medium', dueDate } = req.body || {};
  if (typeof title !== 'string' || typeof location !== 'string' || !title.trim() || !location.trim()) return res.status(400).json({ message: 'Task title and location are required.' });
  if (title.trim().length > TASK_TEXT_LIMIT || location.trim().length > TASK_TEXT_LIMIT) return res.status(400).json({ message: `Keep the title and location under ${TASK_TEXT_LIMIT} characters.` });
  if (!TASK_PRIORITIES.includes(priority)) return res.status(400).json({ message: 'Choose a priority: low, medium or urgent.' });
  if (assignedTo && !state.users.some((user) => user.id === assignedTo && user.active !== false)) return res.status(400).json({ message: 'Choose an active colleague to assign the task to.' });
  // The laundry manager has no Tasks page, so a task given to them would never be seen.
  if (assignedTo && state.users.find((user) => user.id === assignedTo)?.role === 'laundry_manager') return res.status(400).json({ message: 'The laundry manager does not use Tasks. Send them a message instead.' });
  if (dueDate && (typeof dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate)))) return res.status(400).json({ message: 'Choose a valid due date.' });
  const task = { id: randomUUID(), title: title.trim(), location: location.trim(), assignedTo: assignedTo || null, assignedBy: req.user.id, priority, dueDate: dueDate || null, status: 'pending', createdAt: new Date().toISOString() };
  state.tasks.push(task);
  saveRow('tasks', task);
  if (task.assignedTo) notify(task.assignedTo, { type: 'task', fromUserId: req.user.id, urgent: task.priority === 'urgent', title: task.priority === 'urgent' ? 'New urgent task' : 'New task', body: `${task.title} · ${task.location}${task.dueDate ? ` · due ${task.dueDate}` : ''}`, link: { page: 'task', id: task.id } });
  return res.status(201).json({ task });
});

app.patch('/api/tasks/:id/status', authMiddleware, (req, res) => {
  const { status } = req.body || {};
  if (!['pending', 'in_progress', 'completed'].includes(status)) {
    return res.status(400).json({ message: 'Status must be pending, in_progress or completed.' });
  }
  const task = state.tasks.find((entry) => entry.id === req.params.id && !entry.voided);
  if (!task) return res.status(404).json({ message: 'Task not found.' });
  if (!canUpdateTask(currentUser(req), task)) {
    return res.status(403).json({ message: 'Only the assigned staff member, another supervisor or a manager can update this task.' });
  }
  const previous = task.status;
  task.status = status;
  task.updatedAt = new Date().toISOString();
  task.completedAt = status === 'completed' ? task.updatedAt : null;
  task.updatedBy = req.user.id;
  saveRow('tasks', task);
  if (status === 'completed' && previous !== status) clearTaskAlerts(task);
  if (previous !== status) {
    const actor = userName(req.user.id);
    const link = { page: 'task', id: task.id };
    // Who has already been told, so a completed task reaches each manager once (below).
    const told = new Set([req.user.id]);
    const tell = (userId, notification) => { if (!userId || told.has(userId)) return; told.add(userId); notify(userId, notification); };
    // The assignee's progress goes to whoever created the task; a manager's change goes to the assignee.
    const covering = req.user.id !== task.assignedTo && supervisorsTask(currentUser(req), task);
    if (covering) {
      // A supervisor covering a colleague's task: tell the colleague and whoever created the task.
      const verb = { completed: 'completed', in_progress: 'started', pending: 'moved back to pending' }[status];
      tell(task.assignedTo, { type: 'task', fromUserId: req.user.id, title: `${actor} ${verb} your task`, body: task.title, link });
      if (task.assignedBy !== task.assignedTo) tell(task.assignedBy, { type: 'task', fromUserId: req.user.id, title: `${actor} ${verb} a task for ${userName(task.assignedTo)}`, body: task.title, link });
    } else if (req.user.id === task.assignedTo) {
      tell(task.assignedBy, { type: 'task', fromUserId: req.user.id, title: `${actor} ${{ completed: 'completed', in_progress: 'started', pending: 'moved back to pending' }[status]}`, body: task.title, link });
    } else if (task.assignedTo) {
      tell(task.assignedTo, { type: 'task', fromUserId: req.user.id, title: previous === 'completed' ? 'Task reopened' : status === 'completed' ? 'Task marked completed' : status === 'in_progress' ? 'Task in progress' : 'Task moved back to pending', body: `${task.title} · by ${actor}`, link });
    }
    // A completed task also reaches the manager and every assistant manager, whoever created it (user's choice,
    // 2026-11-20). Started / moved back still go only to the people above.
    if (status === 'completed') {
      const forWhom = task.assignedTo && task.assignedTo !== req.user.id ? ` for ${userName(task.assignedTo)}` : '';
      for (const manager of state.users.filter((user) => user.active !== false && ['manager', 'assistant_manager'].includes(user.role))) {
        tell(manager.id, { type: 'task', fromUserId: req.user.id, title: `${actor} completed a task${forWhom}`, body: task.title, link });
      }
    }
  }
  return res.json({ task });
});

// ---------- Task reminders ----------
// An open task (pending or in progress) reminds the person it is assigned to every hour until it is completed. Each
// reminder replaces the last one on the phone (same alert tag), and only the newest stays unread in the bell. Quiet
// hours are kept (the reminder waits for the morning), except for urgent tasks. Once a task is past its due date, the
// manager who assigned it is told, once.
const TASK_REMINDER_MS = (Number(process.env.TASK_REMINDER_MINUTES) || 60) * 60 * 1000;
const TASK_REMINDER_CHECK_MS = Number(process.env.TASK_REMINDER_CHECK_MS) || 5 * 60 * 1000;
const isReminderFor = (task) => (notification) => notification.type === 'task_reminder' && notification.link?.id === task.id;
function clearTaskReminders(task) {
  if (task.assignedTo) markNotificationsRead(task.assignedTo, isReminderFor(task));
}
// A finished or deleted task leaves everyone's bell: its earlier alerts and reminders no longer ask for anything. Notes and
// questions about it stay until read, and so does the news that it was completed (sent afterwards).
function clearTaskAlerts(task, before = new Date().toISOString()) {
  const about = (entry) => ['task', 'task_reminder'].includes(entry.type) && entry.link?.page === 'task' && entry.link.id === task.id && entry.createdAt <= before;
  for (const userId of new Set(state.notifications.filter((entry) => !entry.readAt && about(entry)).map((entry) => entry.userId))) markNotificationsRead(userId, about);
}
function sendTaskReminders() {
  const now = Date.now();
  const today = dateInAppZone(0);
  for (const task of state.tasks) {
    if (task.voided || task.status === 'completed' || !task.assignedTo) continue;
    const assignee = state.users.find((user) => user.id === task.assignedTo && user.active !== false);
    if (!assignee) continue;
    const overdue = Boolean(task.dueDate && task.dueDate < today);
    const link = { page: 'task', id: task.id };
    if (overdue && !task.overdueAlertedAt) {
      task.overdueAlertedAt = new Date(now).toISOString();
      saveRow('tasks', task);
      // Tasks already overdue for over a week when reminders began are long known (the board marks them Overdue).
      if (task.dueDate >= dateInAppZone(-7) && task.assignedBy !== task.assignedTo) notify(task.assignedBy, { type: 'task', title: 'Task overdue', body: `${task.title} · ${assignee.name} · was due ${task.dueDate}`, link });
    }
    if (now - (Date.parse(task.remindedAt || task.createdAt) || 0) < TASK_REMINDER_MS) continue;
    const urgent = task.priority === 'urgent';
    if (!urgent && inQuietHours(notifySettings(assignee))) continue;
    clearTaskReminders(task);
    task.remindedAt = new Date(now).toISOString();
    saveRow('tasks', task);
    notify(assignee.id, { type: 'task_reminder', urgent, title: `Reminder: ${task.status === 'in_progress' ? 'task still in progress' : 'task not started yet'}`, body: `${task.title} · ${task.location}${overdue ? ` · overdue since ${task.dueDate}` : task.dueDate ? ` · due ${task.dueDate}` : ''}. Press Complete when it is done.`, link });
  }
}
setInterval(sendTaskReminders, TASK_REMINDER_CHECK_MS).unref();

// Managers can delete a task (staff only start or complete theirs). Like reports, it is hidden everywhere but kept
// in the database and backups with who deleted it and when. The assignee is told so they stop working on it.
app.delete('/api/tasks/:id', authMiddleware, requireManager, (req, res) => {
  const task = state.tasks.find((entry) => entry.id === req.params.id && !entry.voided);
  if (!task) return res.status(404).json({ message: 'Task not found.' });
  task.voided = true;
  task.voidedAt = new Date().toISOString();
  task.voidedBy = req.user.id;
  task.updatedAt = task.voidedAt;
  saveRow('tasks', task);
  clearTaskAlerts(task);
  if (task.assignedTo && task.status !== 'completed') notify(task.assignedTo, { type: 'task', fromUserId: req.user.id, title: 'Task cancelled', body: `${task.title} · by ${req.currentUser.name}` });
  return res.json({ deleted: true });
});

// ---------- Chat attachments ----------
// Files live on the data volume; only the uploader and the people in a conversation that contains the file can open it.
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ATTACHMENT_KINDS = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'application/pdf': 'file', 'application/msword': 'file', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'file',
  'application/vnd.ms-excel': 'file', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'file', 'text/plain': 'file', 'text/csv': 'file',
  'audio/webm': 'voice', 'audio/ogg': 'voice', 'audio/mp4': 'voice', 'audio/mpeg': 'voice', 'audio/aac': 'voice'
};
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const uploadPath = (id) => path.join(UPLOAD_DIR, id);
// ---------- Chat groups ----------
// A group is a named list of members; its messages carry groupId instead of receiverId. Current members read the
// whole history; someone removed from a group loses access to it, its files and anything shared in it.
const groupById = (id) => (typeof id === 'string' ? state.chatGroups.find((group) => group.id === id && !group.deletedAt) || null : null);
const isGroupMember = (group, userId) => Boolean(group?.members?.includes(userId));
const groupReadByAll = (message) => {
  const others = (groupById(message.groupId)?.members || []).filter((id) => id !== message.senderId);
  return others.length > 0 && others.every((id) => message.readBy?.includes(id));
};
const inMessage = (message, userId) => (message.groupId ? isGroupMember(groupById(message.groupId), userId) : message.senderId === userId || message.receiverId === userId);
const messagesUsing = (attachmentId) => state.messages.filter((message) => !message.deletedAt && message.attachments?.includes(attachmentId));

function canOpenAttachment(attachment, userId) {
  return attachment.ownerId === userId || messagesUsing(attachment.id).some((message) => inMessage(message, userId));
}

function removeAttachment(attachment) {
  fs.rmSync(uploadPath(attachment.id), { force: true });
  state.attachments = state.attachments.filter((entry) => entry.id !== attachment.id);
  deleteRow('attachments', attachment.id);
}

// Uploads that were never sent are removed after a day.
function removeAbandonedUploads() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const attachment of [...state.attachments]) {
    if (new Date(attachment.createdAt).getTime() < cutoff && !messagesUsing(attachment.id).length) removeAttachment(attachment);
  }
}
removeAbandonedUploads();
setInterval(removeAbandonedUploads, 6 * 60 * 60 * 1000).unref();

app.post('/api/attachments', authMiddleware, express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }), (req, res) => {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const kind = ATTACHMENT_KINDS[type];
  if (!kind) return res.status(400).json({ message: 'Only photos, PDF, Word, Excel, text files and voice notes can be attached.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ message: 'The file is empty.' });
  const rawName = (() => { try { return decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { return ''; } })();
  const attachment = {
    id: randomUUID(),
    ownerId: req.user.id,
    name: rawName.replace(/[\\/\r\n"]/g, '_').slice(0, 120) || (kind === 'voice' ? 'Voice message' : 'Attachment'),
    type,
    size: req.body.length,
    kind,
    duration: kind === 'voice' ? Math.min(600, Math.max(0, Math.round(Number(req.headers['x-duration']) || 0))) : null,
    createdAt: new Date().toISOString()
  };
  fs.writeFileSync(uploadPath(attachment.id), req.body);
  state.attachments.push(attachment);
  saveRow('attachments', attachment);
  return res.status(201).json({ attachment: attachmentView(attachment.id) });
});

app.get('/api/attachments/:id', authMiddleware, (req, res) => {
  const attachment = state.attachments.find((entry) => entry.id === req.params.id);
  if (!attachment || !canOpenAttachment(attachment, req.user.id) || !fs.existsSync(uploadPath(attachment.id))) {
    return res.status(404).json({ message: 'Attachment not found.' });
  }
  res.set({
    'Content-Type': attachment.type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=86400',
    'Content-Disposition': `${attachment.kind === 'file' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`
  });
  return res.sendFile(uploadPath(attachment.id));
});

function emitMessage(event, message) {
  const payload = buildMessageEntry(message);
  const targets = message.groupId ? groupById(message.groupId)?.members || [] : [message.receiverId];
  for (const id of new Set([...targets, message.senderId])) io.to(id).emit(event, payload);
  return payload;
}

function ownMessage(req, res) {
  const message = state.messages.find((entry) => entry.id === req.params.id);
  if (!message || message.senderId !== req.user.id || message.system || !inMessage(message, req.user.id)) {
    res.status(404).json({ message: 'Message not found.' });
    return null;
  }
  if (message.deletedAt) {
    res.status(400).json({ message: 'This message was deleted.' });
    return null;
  }
  return message;
}

// ---------- Sharing reports and tasks in chat ----------
// You can open a report or task if it's yours, if you're a manager, or if someone shared it with you in a conversation.
const isManagerRole = (user) => ['manager', 'assistant_manager'].includes(user?.role);
const sharedWith = (kind, id, userId) => state.messages.some((message) => !message.deletedAt && message.share?.kind === kind && message.share.id === id && inMessage(message, userId));
function canSeeReport(user, report) {
  return Boolean(user && report && !report.voided && (isManagerRole(user) || (user.role === 'supervisor' && report.type === 'handover') || report.submittedBy === user.id || report.data?.supervisorId === user.id || (report.type === 'handover' && report.data?.receivedById === user.id) || sharedWith('report', report.id, user.id)));
}
// Supervisors see and update every supervisor's tasks, so whoever is on shift can pick up a colleague's work.
const supervisorsTask = (user, task) => user?.role === 'supervisor' && state.users.find((entry) => entry.id === task?.assignedTo)?.role === 'supervisor';
const canUpdateTask = (user, task) => Boolean(user && task && !task.voided && (isManagerRole(user) || task.assignedTo === user.id || supervisorsTask(user, task)));
function canSeeTask(user, task) {
  return Boolean(user && task && !task.voided && (canUpdateTask(user, task) || sharedWith('task', task.id, user.id)));
}
const LINE_LISTS = ['entries', 'trolleys', 'pantries'];

function lineLabel(report, list, entry, index) {
  if (list === 'trolleys') return entry.block ? `Trolley · Block ${entry.block}` : `Trolley ${index + 1}`;
  if (list === 'pantries') return entry.block ? `Pantry · Block ${entry.block}` : `Pantry ${index + 1}`;
  if (report.type === 'tools') return entry.tool || `Tool ${index + 1}`;
  if (report.type === 'drainage' && !entry.room) return entry.block || `Block ${index + 1}`;
  if (report.type === 'guest_interaction') return entry.hkName || `Housekeeper ${index + 1}`;
  return entry.room ? `Room ${entry.room}` : `Line ${index + 1}`;
}

// What a chat card shows: always the item's current state, not a copy from when it was shared.
function shareView(share) {
  if (!share) return null;
  if (share.kind === 'report') {
    const report = state.reports.find((entry) => entry.id === share.id && !entry.voided);
    if (!report) return { kind: 'report', id: share.id, missing: true };
    const summary = reportSummary(report);
    let line = null;
    const entry = share.line ? report.data?.[share.line.list]?.[share.line.index] : null;
    if (entry) {
      const threshold = FLAG_THRESHOLDS[report.type] ?? 6;
      const scores = Object.keys(entry.scores || {}).map((key) => [key, itemScore(entry, key)]).filter(([, value]) => value !== null);
      line = { ...share.line, label: lineLabel(report, share.line.list, entry, share.line.index), hkName: entry.hkName || null, low: scores.filter(([, value]) => value < threshold).map(([key, value]) => `${key} ${value}`), remarks: entry.remarks || '' };
    }
    return {
      kind: 'report', id: report.id, type: report.type, date: report.date,
      submitterName: state.users.find((user) => user.id === report.submittedBy)?.name || 'Unknown',
      place: report.data?.area || report.data?.block || report.data?.vehicleId || '',
      supervisorName: report.data?.supervisorName || null,
      flagged: summary.flagged, itemCount: summary.itemCount, flaggedCount: summary.flaggedCount, signed: Boolean(report.hodSignedAt), line
    };
  }
  if (share.kind === 'task') {
    const task = state.tasks.find((entry) => entry.id === share.id && !entry.voided);
    if (!task) return { kind: 'task', id: share.id, missing: true };
    return { kind: 'task', id: task.id, title: task.title, location: task.location, status: task.status, priority: task.priority, dueDate: task.dueDate, assigneeName: state.users.find((user) => user.id === task.assignedTo)?.name || null };
  }
  return null;
}

// For the 💬 marker: conversations *you* took part in that shared each report or task.
function discussionIndex(userId) {
  const index = new Map();
  for (const message of state.messages) {
    if (message.deletedAt || !message.share || !inMessage(message, userId)) continue;
    const key = `${message.share.kind}:${message.share.id}`;
    const entry = index.get(key) || { count: 0, lastAt: '', withUserId: null, sharedBy: null, sharedAt: '' };
    entry.count += 1;
    // The latest person who sent *you* this item: the natural person to ask back.
    if ((message.groupId ? message.senderId !== userId : message.receiverId === userId) && String(message.createdAt) > entry.sharedAt) {
      entry.sharedAt = String(message.createdAt);
      entry.sharedBy = message.senderId;
    }
    if (String(message.createdAt) > entry.lastAt) {
      entry.lastAt = String(message.createdAt);
      entry.withUserId = message.groupId || (message.senderId === userId ? message.receiverId : message.senderId);
    }
    index.set(key, entry);
  }
  return index;
}

// ---------- Notifications ----------
// Every alert is stored (for the 🔔 list) and pushed to the person's devices unless they have the app open on screen,
// it's their quiet hours (urgent tasks still come through), or they turned that kind of alert off.
const NOTIFY_CATEGORY = { training: 'training', message: 'messages', question: 'questions', task: 'tasks', task_reminder: 'tasks', report_signed: 'reportSigned', report_flagged: 'reportFlagged', inspected: 'inspected', handover: 'handovers', reaction: 'reactions', laundry: 'laundry', laundry_reminder: 'laundry', stock: 'stock' };
const DEFAULT_NOTIFY = {
  categories: { messages: true, questions: true, tasks: true, reportSigned: true, reportFlagged: true, inspected: true, handovers: true, reactions: false, laundry: true, stock: true, training: true },
  quietHours: { enabled: true, start: '22:00', end: '06:00' },
  preview: true,
  sound: true
};
const REPORT_LABELS = { mattress_rotation: ROOM_CARE.mattress_rotation.label, upholstery: ROOM_CARE.upholstery.label, drainage: ROOM_CARE.drainage.label, neglected: 'Neglected Area', quality: 'Quality Checklist', trolley_pantry: 'Trolley / Pantry', handover: 'Shift Handover', vehicle: 'Vehicle Checklist', tools: 'Tools Control', inspection_rate: 'Inspection Rate Program', guest_interaction: 'Guest Interaction Check' };
const NOTIFICATION_DAYS = 60;

function notifySettings(user) {
  const saved = user?.notify || {};
  return { ...DEFAULT_NOTIFY, ...saved, categories: { ...DEFAULT_NOTIFY.categories, ...(saved.categories || {}) }, quietHours: { ...DEFAULT_NOTIFY.quietHours, ...(saved.quietHours || {}) } };
}

// Push keys are made on first start and kept in the database (env vars override), so there's nothing to configure.
function vapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  let row = state.settings.find((entry) => entry.id === 'vapid');
  if (!row) {
    row = { id: 'vapid', ...webpush.generateVAPIDKeys(), createdAt: new Date().toISOString() };
    state.settings.push(row);
    saveRow('settings', row);
  }
  return { publicKey: row.publicKey, privateKey: row.privateKey };
}
const VAPID = vapidKeys();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || (APP_URL.startsWith('https://') ? APP_URL : 'mailto:hk-sync@example.com'), VAPID.publicKey, VAPID.privateKey);

// The app tells the server whether it's on screen and which chat is open.
const openSockets = (userId) => [...(onlineUsers.get(userId) || [])].map((id) => io.sockets.sockets.get(id)).filter(Boolean);
// A phone that is locked or switched away often cannot send "hidden" first (the page is frozen, or the network is slow),
// so "on screen" is trusted only while the app keeps confirming it; the app re-confirms every 20 seconds while visible.
const PRESENCE_FRESH_MS = Number(process.env.PRESENCE_FRESH_MS) || 45 * 1000;
const isOnScreen = (socket) => socket.data.visible && Date.now() - (socket.data.seenAt || 0) < PRESENCE_FRESH_MS;
const hasAppOnScreen = (userId) => openSockets(userId).some(isOnScreen);
const isReadingChat = (userId, otherId) => openSockets(userId).some((socket) => isOnScreen(socket) && socket.data.chatWith === otherId);

function inQuietHours(settings) {
  if (!settings.quietHours.enabled) return false;
  const now = new Intl.DateTimeFormat('en-GB', { timeZone: APP_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const { start, end } = settings.quietHours;
  return start <= end ? now >= start && now < end : now >= start || now < end;
}

// The Android app gets alerts through Firebase Cloud Messaging. FIREBASE_SERVICE_ACCOUNT holds the Firebase service-account key
// (the downloaded JSON, or the same base64-encoded); without it the app's alerts are off and only web push is sent.
const FCM = (() => {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  try {
    const account = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    if (account.project_id && account.client_email && account.private_key) return account;
  } catch { /* reported below */ }
  console.error('FIREBASE_SERVICE_ACCOUNT is not a valid Firebase service-account key; Android app alerts are off.');
  return null;
})();
let fcmAuth = null;
async function fcmAccessToken() {
  if (fcmAuth && fcmAuth.expires > Date.now() + 60 * 1000) return fcmAuth.token;
  const assertion = jwt.sign({ scope: 'https://www.googleapis.com/auth/firebase.messaging' }, FCM.private_key, { algorithm: 'RS256', issuer: FCM.client_email, audience: 'https://oauth2.googleapis.com/token', expiresIn: '1h' });
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`Firebase sign-in failed (${res.status} ${data.error || ''})`.trim());
  fcmAuth = { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  return fcmAuth.token;
}
// 'sent', or 'gone' when the phone dropped this registration (app removed, data cleared); anything else throws.
async function sendFcm(token, message) {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${FCM.project_id}/messages:send`, { method: 'POST', headers: { Authorization: `Bearer ${await fcmAccessToken()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: { token, ...message } }) });
  if (res.ok) return 'sent';
  const data = await res.json().catch(() => ({}));
  if (res.status === 404 || data.error?.details?.some((detail) => detail.errorCode === 'UNREGISTERED')) return 'gone';
  if (res.status === 401) fcmAuth = null;
  throw Object.assign(new Error(data.error?.message || `FCM ${res.status}`), { statusCode: res.status });
}

// onlyDevice: a web push endpoint or an app token, to reach just that one device (test notifications).
async function sendPush(userId, notification, onlyDevice = null) {
  const unread = state.notifications.filter((entry) => entry.userId === userId && !entry.readAt).length;
  const tag = notification.link ? JSON.stringify(notification.link) : notification.id;
  const payload = JSON.stringify({ id: notification.id, title: notification.title, body: notification.body, link: notification.link, tag, badge: unread });
  // "normal" lets Android hold an alert until the phone is next woken up, which staff see as alerts arriving only when they open the app.
  // Everything except reactions is something to act on, so it goes at "high".
  const urgency = notification.type === 'reaction' ? 'normal' : 'high';
  // Same alert for the Android app: shown by the phone itself (also when the app is closed), grouped by tag like the web version.
  const fcmMessage = {
    data: { id: notification.id, link: JSON.stringify(notification.link || null), badge: String(unread) },
    android: { priority: urgency === 'high' ? 'HIGH' : 'NORMAL', ttl: '86400s', notification: { title: notification.title || 'HK-SYNC', body: notification.body || '', tag, channel_id: 'alerts', notification_count: unread, icon: 'ic_stat_notify', color: '#172B46', default_sound: true, default_vibrate_timings: true } }
  };
  const forget = (subscription) => {
    state.subscriptions = state.subscriptions.filter((entry) => entry.id !== subscription.id);
    deleteRow('subscriptions', subscription.id);
  };
  let delivered = 0;
  const devices = state.subscriptions.filter((entry) => entry.userId === userId && (!onlyDevice || entry.endpoint === onlyDevice || entry.token === onlyDevice));
  // One line per alert (no names or text) so missing alerts can be traced in the server log.
  if (!devices.length) console.log(`Push skipped: no phone registered for user ${String(userId).slice(0, 8)}`);
  for (const subscription of devices) {
    try {
      if (subscription.kind === 'fcm') {
        if (!FCM) continue;
        if (await sendFcm(subscription.token, fcmMessage) === 'gone') { forget(subscription); continue; }
      } else {
        await webpush.sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, payload, { TTL: 24 * 60 * 60, urgency });
      }
      delivered += 1;
    } catch (error) {
      // 404/410 = the browser dropped this registration; forget it.
      if (subscription.kind !== 'fcm' && [404, 410].includes(error.statusCode)) {
        forget(subscription);
      } else {
        console.error('Push failed:', error.statusCode || error.message);
      }
    }
  }
  if (devices.length) console.log(`Push: ${delivered} of ${devices.length} device(s) reached for user ${String(userId).slice(0, 8)}`);
  return delivered;
}

function notify(userId, { type, title, body = '', link = null, urgent = false, fromUserId = null, chat = null }) {
  const user = state.users.find((entry) => entry.id === userId && entry.active !== false);
  if (!user || userId === fromUserId) return null;
  const settings = notifySettings(user);
  if (NOTIFY_CATEGORY[type] && settings.categories[NOTIFY_CATEGORY[type]] === false) return null;
  // Nothing to tell someone who is reading that very conversation.
  if ((type === 'message' || type === 'question') && (chat || fromUserId) && isReadingChat(userId, chat || fromUserId)) return null;
  const notification = { id: randomUUID(), userId, type, title: String(title).slice(0, 120), body: String(body || '').slice(0, 240), link, urgent: Boolean(urgent), createdAt: new Date().toISOString(), readAt: null };
  state.notifications.push(notification);
  saveRow('notifications', notification);
  io.to(userId).emit('notification', notification);
  if (!hasAppOnScreen(userId) && !(inQuietHours(settings) && !urgent)) {
    const hideText = !settings.preview && (type === 'message' || type === 'question');
    sendPush(userId, hideText ? { ...notification, body: 'New message' } : notification).catch(() => {});
  }
  return notification;
}

function markNotificationsRead(userId, matches) {
  const now = new Date().toISOString();
  const ids = [];
  for (const notification of state.notifications) {
    if (notification.userId !== userId || notification.readAt || !matches(notification)) continue;
    notification.readAt = now;
    saveRow('notifications', notification);
    ids.push(notification.id);
  }
  if (ids.length) io.to(userId).emit('notifications:read', { ids });
  return ids.length;
}

function removeOldNotifications() {
  const cutoff = Date.now() - NOTIFICATION_DAYS * 24 * 60 * 60 * 1000;
  for (const notification of state.notifications.filter((entry) => new Date(entry.createdAt).getTime() < cutoff)) deleteRow('notifications', notification.id);
  state.notifications = state.notifications.filter((entry) => new Date(entry.createdAt).getTime() >= cutoff);
}
removeOldNotifications();
// Tasks finished or deleted before their alerts were cleared automatically.
for (const task of state.tasks) if (task.voided || (task.status === 'completed' && task.completedAt)) clearTaskAlerts(task, task.voided ? undefined : new Date(Date.parse(task.completedAt) - 1).toISOString());
setInterval(removeOldNotifications, 24 * 60 * 60 * 1000).unref();

const messageSummary = (message) => message.text || (message.share ? (message.share.kind === 'task' ? '✓ Task' : '📋 Report') : '') || ({ image: '📷 Photo', file: '📎 File', voice: '🎤 Voice message' }[attachmentView(message.attachments?.[0])?.kind] || 'New message');
const userName = (id) => state.users.find((user) => user.id === id)?.name || 'Someone';
function shareTitle(share) {
  if (share.kind === 'task') return `task "${state.tasks.find((task) => task.id === share.id)?.title || ''}"`;
  const report = state.reports.find((entry) => entry.id === share.id);
  if (!report) return 'a report';
  return `${report.submittedBy === share.receiverId ? 'your' : 'the'} ${REPORT_LABELS[report.type] || 'report'}`;
}

app.get('/api/notifications', authMiddleware, (req, res) => {
  // Only what still needs a look: an alert leaves the list once it is opened, or its task or bag is finished (user's choice, 2026-12-19).
  const mine = state.notifications.filter((entry) => entry.userId === req.user.id && !entry.readAt);
  return res.json({ notifications: mine.slice(-50).reverse(), unread: mine.length });
});

app.post('/api/notifications/read', authMiddleware, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
  const count = markNotificationsRead(req.user.id, (entry) => req.body?.all || ids?.includes(entry.id));
  return res.json({ updated: count });
});

// Clear notifications from the bell: one ({ ids: [...] }) or all of them ({ all: true }). Only your own.
app.post('/api/notifications/clear', authMiddleware, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (!ids && !req.body?.all) return res.status(400).json({ message: 'Choose the notifications to clear.' });
  const gone = state.notifications.filter((entry) => entry.userId === req.user.id && (req.body?.all || ids.includes(entry.id)));
  for (const notification of gone) deleteRow('notifications', notification.id);
  const cleared = new Set(gone.map((entry) => entry.id));
  state.notifications = state.notifications.filter((entry) => !cleared.has(entry.id));
  if (cleared.size) io.to(req.user.id).emit('notifications:cleared', { ids: [...cleared] });
  return res.json({ cleared: cleared.size });
});

app.get('/api/push/key', authMiddleware, (req, res) => res.json({ publicKey: VAPID.publicKey }));

app.post('/api/push/subscribe', authMiddleware, (req, res) => {
  // The Android app sends its Firebase device token instead of a web push subscription.
  if (req.body?.native) {
    if (!FCM) return res.status(503).json({ message: 'App notifications are not set up on the server yet.' });
    const token = String(req.body.native.token || '');
    if (!/^[\w:.-]{20,4096}$/.test(token)) return res.status(400).json({ message: 'This phone did not provide a valid notification registration.' });
    const id = createHash('sha256').update(`fcm:${token}`).digest('hex');
    const entry = { id, userId: req.user.id, kind: 'fcm', token, platform: 'android', userAgent: String(req.headers['user-agent'] || '').slice(0, 200), createdAt: new Date().toISOString() };
    state.subscriptions = [...state.subscriptions.filter((item) => item.id !== id), entry];
    saveRow('subscriptions', entry);
    return res.status(201).json({ ok: true, devices: state.subscriptions.filter((item) => item.userId === req.user.id).length });
  }
  const subscription = req.body?.subscription;
  const endpoint = String(subscription?.endpoint || '');
  // Only real browser push services (Google/Chrome, Mozilla/Firefox, Apple/Safari, Microsoft/Edge): the server posts to this
  // address on every alert, so it must never be an address of the user's choosing.
  const pushHost = (() => { try { const url = new URL(endpoint); return url.protocol === 'https:' ? url.hostname : ''; } catch { return ''; } })();
  const knownPushService = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/.test(pushHost);
  if (!knownPushService || !subscription?.keys?.p256dh || !subscription?.keys?.auth) return res.status(400).json({ message: 'This browser did not provide a valid push registration.' });
  const id = createHash('sha256').update(endpoint).digest('hex');
  // A shared device belongs to whoever registered it last.
  const entry = { id, userId: req.user.id, endpoint, keys: { p256dh: String(subscription.keys.p256dh), auth: String(subscription.keys.auth) }, userAgent: String(req.headers['user-agent'] || '').slice(0, 200), createdAt: new Date().toISOString() };
  state.subscriptions = [...state.subscriptions.filter((item) => item.id !== id), entry];
  saveRow('subscriptions', entry);
  return res.status(201).json({ ok: true, devices: state.subscriptions.filter((item) => item.userId === req.user.id).length });
});

app.post('/api/push/unsubscribe', authMiddleware, (req, res) => {
  const id = createHash('sha256').update(req.body?.token ? `fcm:${req.body.token}` : String(req.body?.endpoint || '')).digest('hex');
  const found = state.subscriptions.find((item) => item.id === id && item.userId === req.user.id);
  if (found) {
    state.subscriptions = state.subscriptions.filter((item) => item.id !== id);
    deleteRow('subscriptions', id);
  }
  return res.json({ ok: true });
});

app.post('/api/push/test', authMiddleware, async (req, res) => {
  const device = req.body?.token || req.body?.endpoint || null;
  if (!state.subscriptions.some((item) => item.userId === req.user.id && (!device || item.endpoint === device || item.token === device))) return res.status(400).json({ message: 'Notifications are not turned on for this device yet.' });
  const delivered = await sendPush(req.user.id, { id: randomUUID(), title: 'HK SYNC test notification', body: 'Notifications are working on this device. 🎉', link: { page: 'account' }, urgent: true }, device);
  return delivered ? res.json({ ok: true }) : res.status(502).json({ message: 'The notification could not be delivered. Try turning notifications off and on again.' });
});

app.get('/api/users/me/notify', authMiddleware, (req, res) => {
  return res.json({ settings: notifySettings(currentUser(req)), devices: state.subscriptions.filter((item) => item.userId === req.user.id).length, timezone: APP_TIMEZONE });
});

app.put('/api/users/me/notify', authMiddleware, (req, res) => {
  const user = currentUser(req);
  const body = req.body || {};
  const current = notifySettings(user);
  const time = (value, fallback) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value)) ? String(value) : fallback);
  user.notify = {
    categories: Object.fromEntries(Object.keys(DEFAULT_NOTIFY.categories).map((key) => [key, typeof body.categories?.[key] === 'boolean' ? body.categories[key] : current.categories[key]])),
    quietHours: { enabled: typeof body.quietHours?.enabled === 'boolean' ? body.quietHours.enabled : current.quietHours.enabled, start: time(body.quietHours?.start, current.quietHours.start), end: time(body.quietHours?.end, current.quietHours.end) },
    preview: typeof body.preview === 'boolean' ? body.preview : current.preview,
    sound: typeof body.sound === 'boolean' ? body.sound : current.sound
  };
  saveRow('users', user);
  return res.json({ settings: notifySettings(user) });
});

// One summary per person you have messaged: last message and how many of theirs you haven't read.
app.get('/api/messages', authMiddleware, (req, res) => {
  const summaries = new Map();
  const groups = new Map(state.chatGroups.filter((group) => !group.deletedAt && group.members.includes(req.user.id)).map((group) => [group.id, { ...groupView(group, req.user.id), lastMessage: null, unread: 0 }]));
  for (const msg of state.messages) {
    if (msg.groupId) {
      const summary = groups.get(msg.groupId);
      if (!summary) continue;
      if (!summary.lastMessage || new Date(msg.createdAt) > new Date(summary.lastMessage.createdAt)) summary.lastMessage = buildMessageEntry(msg);
      if (!msg.system && !msg.deletedAt && msg.senderId !== req.user.id && !msg.readBy?.includes(req.user.id)) summary.unread += 1;
      continue;
    }
    if (msg.senderId !== req.user.id && msg.receiverId !== req.user.id) continue;
    const otherId = msg.senderId === req.user.id ? msg.receiverId : msg.senderId;
    const summary = summaries.get(otherId) || { userId: otherId, lastMessage: null, unread: 0 };
    if (!summary.lastMessage || new Date(msg.createdAt) > new Date(summary.lastMessage.createdAt)) summary.lastMessage = buildMessageEntry(msg);
    if (msg.receiverId === req.user.id && !msg.read) summary.unread += 1;
    summaries.set(otherId, summary);
  }
  return res.json({ conversations: [...summaries.values()], groups: [...groups.values()] });
});

app.post('/api/messages/:userId/read', authMiddleware, (req, res) => {
  const group = groupById(req.params.userId);
  if (group) {
    if (!isGroupMember(group, req.user.id)) return res.status(404).json({ message: 'Group not found.' });
    let marked = 0;
    for (const msg of state.messages) {
      if (msg.groupId !== group.id || msg.senderId === req.user.id || msg.readBy?.includes(req.user.id)) continue;
      msg.readBy = [...(msg.readBy || []), req.user.id];
      saveRow('messages', msg);
      marked += 1;
    }
    markNotificationsRead(req.user.id, (entry) => entry.link?.page === 'messages' && entry.link.groupId === group.id);
    if (marked) {
      io.to(req.user.id).emit('messages:read', { groupId: group.id });
      for (const id of group.members) if (id !== req.user.id) io.to(id).emit('group:read', { groupId: group.id, by: req.user.id });
    }
    return res.json({ updated: marked });
  }
  let updated = 0;
  for (const msg of state.messages) {
    if (msg.senderId === req.params.userId && msg.receiverId === req.user.id && !msg.read) {
      msg.read = true;
      saveRow('messages', msg);
      updated += 1;
    }
  }
  markNotificationsRead(req.user.id, (entry) => entry.link?.page === 'messages' && entry.link.userId === req.params.userId);
  if (updated) {
    io.to(req.user.id).emit('messages:read', { userId: req.params.userId });
    io.to(req.params.userId).emit('messages:seen', { by: req.user.id });
  }
  return res.json({ updated });
});

app.get('/api/messages/:userId', authMiddleware, (req, res) => {
  const withUserId = req.params.userId;
  const group = groupById(withUserId);
  if (group) {
    if (!isGroupMember(group, req.user.id)) return res.status(404).json({ message: 'Group not found.' });
    const messages = state.messages.filter((msg) => msg.groupId === group.id).map(buildMessageEntry).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return res.json({ messages, group: groupView(group, req.user.id) });
  }
  const messages = state.messages
    .filter((msg) =>
      (msg.senderId === req.user.id && msg.receiverId === withUserId) ||
      (msg.senderId === withUserId && msg.receiverId === req.user.id)
    )
    .map(buildMessageEntry)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  return res.json({ messages });
});

app.post('/api/messages', authMiddleware, (req, res) => {
  const { receiverId, text, replyTo, share } = req.body || {};
  const attachmentIds = Array.isArray(req.body?.attachments) ? [...new Set(req.body.attachments)].slice(0, 10) : [];

  if (!receiverId || (!String(text || '').trim() && !attachmentIds.length && !share)) {
    return res.status(400).json({ message: 'Write a message or add an attachment.' });
  }
  if (attachmentIds.some((id) => state.attachments.find((entry) => entry.id === id)?.ownerId !== req.user.id)) {
    return res.status(400).json({ message: 'One of the attachments could not be found. Try adding it again.' });
  }
  let cleanShare = null;
  if (share) {
    const viewer = currentUser(req);
    if (share.kind === 'report') {
      const report = state.reports.find((entry) => entry.id === share.id);
      if (!canSeeReport(viewer, report)) return res.status(404).json({ message: 'Report not found.' });
      cleanShare = { kind: 'report', id: report.id };
      if (share.line) {
        const index = Number(share.line.index);
        if (!LINE_LISTS.includes(share.line.list) || !Number.isInteger(index) || !report.data?.[share.line.list]?.[index]) return res.status(400).json({ message: 'That line is not in this report.' });
        cleanShare.line = { list: share.line.list, index };
      }
    } else if (share.kind === 'task') {
      const task = state.tasks.find((entry) => entry.id === share.id);
      if (!canSeeTask(viewer, task)) return res.status(404).json({ message: 'Task not found.' });
      cleanShare = { kind: 'task', id: task.id };
    } else {
      return res.status(400).json({ message: 'Only reports and tasks can be shared.' });
    }
  }
  const group = groupById(receiverId);
  if (group && !isGroupMember(group, req.user.id)) return res.status(404).json({ message: 'Group not found.' });
  if (String(text || '').trim().length > 2000) return res.status(400).json({ message: 'Messages can be at most 2000 characters.' });
  const repliedTo = replyTo ? state.messages.find((entry) => entry.id === replyTo) : null;
  if (group) {
    if (replyTo && (!repliedTo || repliedTo.groupId !== group.id)) return res.status(400).json({ message: 'You can only reply to a message in this conversation.' });
    const groupMessage = { id: randomUUID(), groupId: group.id, senderId: req.user.id, receiverId: null, text: String(text || '').trim(), attachments: attachmentIds, replyTo: repliedTo?.id || null, share: cleanShare, reactions: {}, createdAt: new Date().toISOString(), readBy: [req.user.id] };
    state.messages.push(groupMessage);
    saveRow('messages', groupMessage);
    notifyGroup(group, groupMessage);
    return res.status(201).json({ message: emitMessage('new-message', groupMessage) });
  }
  if (replyTo && (!repliedTo || !inMessage(repliedTo, req.user.id) || !inMessage(repliedTo, receiverId))) {
    return res.status(400).json({ message: 'You can only reply to a message in this conversation.' });
  }

  const receiver = state.users.find((user) => user.id === receiverId);
  if (!receiver || receiver.active === false) {
    return res.status(404).json({ message: 'Recipient user not found.' });
  }
  if (receiverId === req.user.id) {
    return res.status(400).json({ message: 'You cannot message yourself.' });
  }
  if (String(text || '').trim().length > 2000) {
    return res.status(400).json({ message: 'Messages can be at most 2000 characters.' });
  }

  const message = {
    id: randomUUID(),
    senderId: req.user.id,
    receiverId,
    text: String(text || '').trim(),
    attachments: attachmentIds,
    replyTo: repliedTo?.id || null,
    share: cleanShare,
    reactions: {},
    createdAt: new Date().toISOString(),
    read: false
  };

  state.messages.push(message);
  saveRow('messages', message);
  const sender = userName(req.user.id);
  notify(receiverId, cleanShare
    ? { type: 'question', fromUserId: req.user.id, title: `${sender} · question about ${shareTitle({ ...cleanShare, receiverId })}`, body: message.text || 'Tap to see what it is about.', link: { page: 'messages', userId: req.user.id } }
    : { type: 'message', fromUserId: req.user.id, title: sender, body: messageSummary(message), link: { page: 'messages', userId: req.user.id } });
  return res.status(201).json({ message: emitMessage('new-message', message) });
});

// Forward to one or more colleagues; the copy credits the original author.
app.post('/api/messages/forward', authMiddleware, (req, res) => {
  const original = state.messages.find((entry) => entry.id === req.body?.messageId);
  if (!original || original.deletedAt || !inMessage(original, req.user.id)) return res.status(404).json({ message: 'Message not found.' });
  const receiverIds = Array.isArray(req.body?.receiverIds) ? [...new Set(req.body.receiverIds)].slice(0, 20) : [];
  const targetGroups = receiverIds.map(groupById).filter((group) => isGroupMember(group, req.user.id));
  const receivers = receiverIds.filter((id) => !targetGroups.some((group) => group.id === id)).map((id) => state.users.find((user) => user.id === id && user.active !== false && user.id !== req.user.id));
  if ((!receivers.length && !targetGroups.length) || receivers.some((user) => !user)) return res.status(400).json({ message: 'Choose who to forward it to.' });
  const author = original.forwardedFrom || { senderId: original.senderId, name: state.users.find((user) => user.id === original.senderId)?.name || 'Unknown' };
  const toGroups = targetGroups.map((group) => {
    const message = { id: randomUUID(), groupId: group.id, senderId: req.user.id, receiverId: null, text: original.text, attachments: [...(original.attachments || [])], share: original.share || null, replyTo: null, forwardedFrom: author, reactions: {}, createdAt: new Date().toISOString(), readBy: [req.user.id] };
    state.messages.push(message);
    saveRow('messages', message);
    notifyGroup(group, message, 'Forwarded: ');
    return emitMessage('new-message', message);
  });
  const sent = receivers.map((receiver) => {
    const message = { id: randomUUID(), senderId: req.user.id, receiverId: receiver.id, text: original.text, attachments: [...(original.attachments || [])], share: original.share || null, replyTo: null, forwardedFrom: author, reactions: {}, createdAt: new Date().toISOString(), read: false };
    state.messages.push(message);
    saveRow('messages', message);
    notify(receiver.id, { type: 'message', fromUserId: req.user.id, title: userName(req.user.id), body: `Forwarded: ${messageSummary(message)}`, link: { page: 'messages', userId: req.user.id } });
    return emitMessage('new-message', message);
  });
  return res.status(201).json({ messages: [...sent, ...toGroups] });
});

app.patch('/api/messages/:id', authMiddleware, (req, res) => {
  const message = ownMessage(req, res);
  if (!message) return undefined;
  const text = String(req.body?.text || '').trim();
  if (!text && !message.attachments?.length) return res.status(400).json({ message: 'A message cannot be empty.' });
  if (text.length > 2000) return res.status(400).json({ message: 'Messages can be at most 2000 characters.' });
  if (text !== message.text) {
    message.text = text;
    message.editedAt = new Date().toISOString();
    saveRow('messages', message);
  }
  return res.json({ message: emitMessage('message-updated', message) });
});

// Deleting removes the message and its files for both people (files stay if a forwarded copy still uses them).
app.delete('/api/messages/:id', authMiddleware, (req, res) => {
  const message = ownMessage(req, res);
  if (!message) return undefined;
  const attachmentIds = message.attachments || [];
  message.deletedAt = new Date().toISOString();
  message.text = '';
  message.attachments = [];
  message.reactions = {};
  delete message.forwardedFrom;
  saveRow('messages', message);
  for (const id of attachmentIds) {
    const attachment = state.attachments.find((entry) => entry.id === id);
    if (attachment && !messagesUsing(id).length) removeAttachment(attachment);
  }
  return res.json({ message: emitMessage('message-updated', message) });
});

// One reaction per person: choosing the same emoji again removes it.
app.post('/api/messages/:id/reactions', authMiddleware, (req, res) => {
  const message = state.messages.find((entry) => entry.id === req.params.id);
  if (!message || message.deletedAt || !inMessage(message, req.user.id)) return res.status(404).json({ message: 'Message not found.' });
  const emoji = req.body?.emoji;
  if (!REACTIONS.includes(emoji)) return res.status(400).json({ message: 'Unknown reaction.' });
  const reactions = message.reactions || {};
  const had = reactions[emoji]?.includes(req.user.id);
  for (const key of Object.keys(reactions)) {
    reactions[key] = reactions[key].filter((id) => id !== req.user.id);
    if (!reactions[key].length) delete reactions[key];
  }
  if (!had) reactions[emoji] = [...(reactions[emoji] || []), req.user.id];
  message.reactions = reactions;
  saveRow('messages', message);
  if (!had) notify(message.senderId, { type: 'reaction', fromUserId: req.user.id, title: `${userName(req.user.id)} reacted ${emoji}`, body: messageSummary(message), link: message.groupId ? { page: 'messages', groupId: message.groupId } : { page: 'messages', userId: req.user.id } });
  return res.json({ message: emitMessage('message-updated', message) });
});

// ---------- Chat group management ----------
// Anyone can start a group; its creator and any manager rename it and add or remove people; anyone can leave.
// Changes are posted in the group as small notes, so everyone sees who was added or removed and by whom.
const GROUP_NAME_MAX = 60;
const GROUP_MEMBERS_MAX = 50;
const canManageGroup = (group, user) => Boolean(user && (group.createdBy === user.id || isManagerRole(user)));
function groupView(group, userId) {
  return { id: group.id, name: group.name, members: group.members, createdBy: group.createdBy, createdAt: group.createdAt, canManage: canManageGroup(group, state.users.find((user) => user.id === userId)) };
}
const nameList = (ids) => ids.map(userName).join(', ');
function groupNote(group, actorId, text) {
  const note = { id: randomUUID(), groupId: group.id, senderId: actorId, receiverId: null, system: true, text, attachments: [], reactions: {}, createdAt: new Date().toISOString(), readBy: [...group.members] };
  state.messages.push(note);
  saveRow('messages', note);
  emitMessage('new-message', note);
}
const groupsChanged = (group, extraIds = []) => { for (const id of new Set([...group.members, ...extraIds])) io.to(id).emit('groups:changed', { groupId: group.id }); };
function notifyGroup(group, message, prefix = '') {
  const sender = userName(message.senderId);
  for (const memberId of group.members) {
    if (memberId === message.senderId) continue;
    notify(memberId, message.share && !prefix
      ? { type: 'question', fromUserId: message.senderId, chat: group.id, title: `${sender} · question in ${group.name}`, body: `About ${shareTitle({ ...message.share, receiverId: memberId })}${message.text ? `: ${message.text}` : ''}`, link: { page: 'messages', groupId: group.id } }
      : { type: 'message', fromUserId: message.senderId, chat: group.id, title: group.name, body: `${sender}: ${prefix}${messageSummary(message)}`, link: { page: 'messages', groupId: group.id } });
  }
}
const cleanGroupName = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, GROUP_NAME_MAX);
const activeColleagues = (ids, exceptId) => [...new Set(Array.isArray(ids) ? ids : [])].filter((id) => id !== exceptId && state.users.some((user) => user.id === id && user.active !== false));

app.post('/api/groups', authMiddleware, (req, res) => {
  const name = cleanGroupName(req.body?.name);
  if (!name) return res.status(400).json({ message: 'Give the group a name.' });
  const others = activeColleagues(req.body?.memberIds, req.user.id);
  if (!others.length) return res.status(400).json({ message: 'Add at least one person to the group.' });
  if (others.length + 1 > GROUP_MEMBERS_MAX) return res.status(400).json({ message: `A group can have at most ${GROUP_MEMBERS_MAX} people.` });
  const group = { id: randomUUID(), name, members: [req.user.id, ...others], createdBy: req.user.id, createdAt: new Date().toISOString() };
  state.chatGroups.push(group);
  saveRow('chat_groups', group);
  groupNote(group, req.user.id, `${userName(req.user.id)} created the group and added ${nameList(others)}`);
  for (const id of others) notify(id, { type: 'message', fromUserId: req.user.id, chat: group.id, title: group.name, body: `${userName(req.user.id)} added you to the group`, link: { page: 'messages', groupId: group.id } });
  groupsChanged(group);
  return res.status(201).json({ group: groupView(group, req.user.id) });
});

app.patch('/api/groups/:id', authMiddleware, (req, res) => {
  const group = groupById(req.params.id);
  const actor = currentUser(req);
  if (!group || (!isGroupMember(group, req.user.id) && !isManagerRole(actor))) return res.status(404).json({ message: 'Group not found.' });
  if (!canManageGroup(group, actor)) return res.status(403).json({ message: 'Only the person who created the group or a manager can change it.' });
  const name = req.body?.name === undefined ? group.name : cleanGroupName(req.body.name);
  if (!name) return res.status(400).json({ message: 'Give the group a name.' });
  const add = activeColleagues(req.body?.add, null).filter((id) => !group.members.includes(id));
  const remove = [...new Set(Array.isArray(req.body?.remove) ? req.body.remove : [])].filter((id) => group.members.includes(id));
  if (group.members.length + add.length - remove.length > GROUP_MEMBERS_MAX) return res.status(400).json({ message: `A group can have at most ${GROUP_MEMBERS_MAX} people.` });
  const actorName = userName(req.user.id);
  if (name !== group.name) { group.name = name; groupNote(group, req.user.id, `${actorName} renamed the group to "${name}"`); }
  if (add.length) {
    group.members = [...group.members, ...add];
    groupNote(group, req.user.id, `${actorName} added ${nameList(add)}`);
    for (const id of add) notify(id, { type: 'message', fromUserId: req.user.id, chat: group.id, title: group.name, body: `${actorName} added you to the group`, link: { page: 'messages', groupId: group.id } });
  }
  if (remove.length) {
    groupNote(group, req.user.id, `${actorName} removed ${nameList(remove)}`);
    group.members = group.members.filter((id) => !remove.includes(id));
  }
  group.updatedAt = new Date().toISOString();
  if (!group.members.length) group.deletedAt = group.updatedAt;
  saveRow('chat_groups', group);
  groupsChanged(group, remove);
  return res.json({ group: groupView(group, req.user.id) });
});

app.post('/api/groups/:id/leave', authMiddleware, (req, res) => {
  const group = groupById(req.params.id);
  if (!group || !isGroupMember(group, req.user.id)) return res.status(404).json({ message: 'Group not found.' });
  groupNote(group, req.user.id, `${userName(req.user.id)} left the group`);
  group.members = group.members.filter((id) => id !== req.user.id);
  group.updatedAt = new Date().toISOString();
  if (!group.members.length) group.deletedAt = group.updatedAt;
  saveRow('chat_groups', group);
  groupsChanged(group, [req.user.id]);
  return res.json({ ok: true });
});

// Sockets must present a valid JWT (socket.io-client: `io(url, { auth: { token } })`); the user id always comes from the token, never from the client.
io.use((socket, next) => {
  try {
    const decoded = jwt.verify(socket.handshake.auth?.token || '', JWT_SECRET);
    const user = state.users.find((entry) => entry.id === decoded.id);
    if (!user || user.active === false || issuedBeforePasswordChange(decoded, user)) return next(new Error('Unauthorized'));
    socket.authUserId = user.id;
    next();
  } catch (error) {
    next(new Error('Unauthorized'));
  }
});

io.on('connection', (socket) => {
  const userId = socket.authUserId;
  socket.join(userId);
  const sockets = onlineUsers.get(userId) || new Set();
  sockets.add(socket.id);
  onlineUsers.set(userId, sockets);
  if (sockets.size === 1) io.emit('presence:update', { userId, isOnline: true });

  socket.on('register-user', () => {});

  socket.data.visible = false;
  socket.data.chatWith = null;
  socket.on('client-state', (clientState) => {
    socket.data.visible = Boolean(clientState?.visible);
    socket.data.seenAt = Date.now();
    socket.data.chatWith = typeof clientState?.chatWith === 'string' ? clientState.chatWith : null;
  });

  // "typing…" is relayed only to an active colleague; nothing is stored.
  socket.on('typing', (to) => {
    const group = groupById(to);
    if (group) {
      if (isGroupMember(group, userId)) for (const id of group.members) if (id !== userId) io.to(id).emit('typing', { from: group.id, who: userId });
      return;
    }
    if (typeof to === 'string' && to !== userId && state.users.some((user) => user.id === to && user.active !== false)) io.to(to).emit('typing', { from: userId });
  });

  socket.on('disconnect', () => {
    const remaining = onlineUsers.get(userId);
    remaining?.delete(socket.id);
    if (!remaining?.size) {
      onlineUsers.delete(userId);
      io.emit('presence:update', { userId, isOnline: false });
    }
  });
});

// ---------- Backups ----------
// Nightly after 02:00 hotel time (and soon after start if the last one is over a day old). Only the manager can
// see, run or download backups: a backup holds everything, including password hashes.
const BACKUP_HOUR = 2;
let backupRunning = null;
const backupRecord = () => state.settings.find((entry) => entry.id === 'backup') || null;
function saveBackupRecord(changes) {
  let record = backupRecord();
  if (!record) { record = { id: 'backup' }; state.settings.push(record); }
  Object.assign(record, changes);
  saveRow('settings', record);
  return record;
}
const hotelHour = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: APP_TIMEZONE, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));

function backupNow(trigger) {
  if (backupRunning) return backupRunning;
  backupRunning = (async () => {
    const startedAt = new Date().toISOString();
    try {
      const result = await runBackup({ database, dataDir: DATA_DIR, uploadDir: UPLOAD_DIR, attachmentIds: state.attachments.map((entry) => entry.id), photoDir: PHOTO_DIR, photoNames: photoFileNames(), today: appToday() });
      saveBackupRecord({ lastSuccess: { at: new Date().toISOString(), day: appToday(), trigger, ...result }, lastError: null });
      console.log(`Backup saved: ${result.key} (${Math.round(result.size / 1024)} KB, ${result.filesUploaded} new chat files, ${result.photosUploaded} new report photos, ${result.snapshotsKept} copies kept).`);
      return result;
    } catch (error) {
      saveBackupRecord({ lastError: { at: startedAt, trigger, message: describeError(error) } });
      console.error('Backup failed:', describeError(error));
      throw error;
    } finally {
      backupRunning = null;
    }
  })();
  return backupRunning;
}

function scheduledBackup() {
  if (!backupConfigured || backupRunning) return;
  const record = backupRecord();
  const lastAt = record?.lastSuccess?.at ? new Date(record.lastSuccess.at).getTime() : 0;
  // After a failure, wait an hour before trying again.
  if (record?.lastError && Date.now() - new Date(record.lastError.at).getTime() < 60 * 60 * 1000) return;
  const overdue = Date.now() - lastAt > 26 * 60 * 60 * 1000;
  const tonightsDue = hotelHour() >= BACKUP_HOUR && record?.lastSuccess?.day !== appToday();
  if (overdue || tonightsDue) backupNow('scheduled').catch(() => {});
}
if (backupConfigured) {
  setTimeout(scheduledBackup, 60 * 1000).unref();
  setInterval(scheduledBackup, 10 * 60 * 1000).unref();
} else {
  console.log('Backups are not set up (BACKUP_* settings missing).');
}

function requireOwnerManager(req, res, next) {
  if (req.currentUser.role !== 'manager') return res.status(403).json({ message: 'Only the manager can manage backups.' });
  next();
}
async function backupStatus() {
  const record = backupRecord();
  let snapshots = [];
  let listError = null;
  if (backupConfigured) {
    try { snapshots = await listSnapshots(); } catch (error) { listError = describeError(error); }
  }
  return { configured: backupConfigured, running: Boolean(backupRunning), lastSuccess: record?.lastSuccess || null, lastError: record?.lastError || listError && { at: new Date().toISOString(), message: listError }, snapshots: snapshots.slice(0, 30), schedule: { hour: BACKUP_HOUR, timezone: APP_TIMEZONE, dailyKept: DAILY_KEEP, monthlyKept: MONTHLY_KEEP } };
}

app.get('/api/backups', authMiddleware, requireManager, requireOwnerManager, async (req, res) => res.json(await backupStatus()));

app.post('/api/backups/run', authMiddleware, requireManager, requireOwnerManager, async (req, res) => {
  if (!backupConfigured) return res.status(400).json({ message: 'Backups are not set up yet.' });
  try {
    await backupNow(`manual by ${req.currentUser.name}`);
  } catch (error) {
    return res.status(502).json({ message: `The backup failed: ${describeError(error)}`, status: await backupStatus() });
  }
  return res.json(await backupStatus());
});

// A copy to keep somewhere else (a computer, Google Drive). Chat files are only in the bucket backups.
app.get('/api/backups/download', authMiddleware, requireManager, requireOwnerManager, async (req, res) => {
  const snapshot = await databaseSnapshot(database, DATA_DIR);
  res.set({ 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="hk-sync-backup-${appToday()}.sqlite.gz"`, 'Cache-Control': 'no-store' });
  return res.send(snapshot);
});

// ---------- Contract review ----------
// End-of-year evidence for renewing housekeepers' and supervisors' contracts, from one financial year's inspections.
// The app suggests a band; the manager records the decision and the reason. Only the manager can open it, unless they
// share it with assistant managers (who can then read it, not decide); housekeepers and supervisors never see it.
// The bands are the hotel's own rules and the manager can change them; these are the starting values.
//   Housekeepers (every inspected room, trolley/pantry line and guest check, scored out of 10):
//     meets standard: year average 8.0+ and no area below 7.0; improvement plan: 7.0–7.9 or an area below 7.0;
//     below standard: under 7.0, or 1 in 4+ inspections failed (under 6); not enough evidence: fewer than 12
//     inspections, or all by one supervisor.
//   Supervisors (Inspection Rate Program rooms, out of 60): meets: average 48+ and 90%+ rooms pass the 36/60 mark;
//     improvement plan: 42–47 or 75–89% pass; below: under 42 or under 75% pass; not enough: under 6 sessions or 20 rooms.
//     (Until Entrance Area was added rooms were out of 50 and these were 40 and 35: the same 80% and 70%.)
const REVIEW_BANDS = {
  hk: { meetsAverage: 8, areaMinimum: 7, belowAverage: 7, failedBelow: 6, failedShare: 0.25, minInspections: 12, minSupervisors: 2 },
  supervisor: { meetsAverage: 48, meetsPassRate: 0.9, belowAverage: 42, belowPassRate: 0.75, minSessions: 6, minRooms: 20 }
};
// Allowed range of each band setting: [min, max, whole numbers only].
const REVIEW_BAND_LIMITS = {
  hk: { meetsAverage: [0, 10], areaMinimum: [0, 10], belowAverage: [0, 10], failedBelow: [0, 10], failedShare: [0, 1], minInspections: [0, 500, true], minSupervisors: [1, 50, true] },
  supervisor: { meetsAverage: [0, 60], meetsPassRate: [0, 1], belowAverage: [0, 60], belowPassRate: [0, 1], minSessions: [0, 500, true], minRooms: [0, 5000, true] }
};
const REVIEW_DECISIONS = ['undecided', 'renew', 'renew_with_plan', 'do_not_renew'];
const HK_REVIEW_AREAS = ['cleaning', 'hygiene', 'trolleyPantry', 'guestInteraction'];
const REVIEW_AREA_LABELS = { cleaning: 'Cleaning', hygiene: 'Hygiene', trolleyPantry: 'Trolley / pantry', guestInteraction: 'Guest interaction' };

const reviewSettings = () => state.settings.find((entry) => entry.id === 'contract-review') || { id: 'contract-review', shareWithAssistants: false, bands: {}, decisions: {}, log: [] };
function saveReviewSettings(changes) {
  const next = { ...reviewSettings(), ...changes };
  state.settings = [...state.settings.filter((entry) => entry.id !== 'contract-review'), next];
  saveRow('settings', next);
  return next;
}
// Supervisor averages saved before rooms went to 60 (no scale noted) were out of 50, so they are read ×1.2.
const reviewBands = () => {
  const saved = reviewSettings().bands || {};
  const supervisor = { ...saved.supervisor };
  if (saved.supervisor && saved.supervisorScale !== IRP_SCALE) for (const field of ['meetsAverage', 'belowAverage']) if (supervisor[field] !== undefined) supervisor[field] = round1(supervisor[field] * IRP_SCALE / 50);
  return { hk: { ...REVIEW_BANDS.hk, ...saved.hk }, supervisor: { ...REVIEW_BANDS.supervisor, ...supervisor } };
};
const reviewKey = (year, kind, key) => `${year}:${kind}:${kind === 'hk' ? nameKey(key) : key}`;

function requireReviewReader(req, res, next) {
  const user = currentUser(req);
  if (user?.role === 'manager' || (user?.role === 'assistant_manager' && reviewSettings().shareWithAssistants)) { req.currentUser = user; return next(); }
  return res.status(403).json({ message: user?.role === 'assistant_manager' ? 'The manager has not shared contract reviews with assistant managers.' : 'Only the manager can open contract reviews.' });
}
function requireReviewOwner(req, res, next) {
  const user = currentUser(req);
  if (user?.role !== 'manager') return res.status(403).json({ message: 'Only the manager can change contract reviews.' });
  req.currentUser = user;
  return next();
}

const pct = (share) => `${Math.round(share * 100)}%`;
// A first-half / second-half comparison of the year's scores: enough to say whether someone is getting better or worse.
function reviewTrend(timeline, scale) {
  if (timeline.length < 6) return null;
  const sorted = [...timeline].sort((a, b) => a.date.localeCompare(b.date));
  const half = Math.floor(sorted.length / 2);
  const change = average(sorted.slice(half).map((item) => item.score)) - average(sorted.slice(0, half).map((item) => item.score));
  const step = scale / 30; // 0.3 out of 10, 1.5 out of 50
  return { change: round1(change), direction: change >= step ? 'improving' : change <= -step ? 'declining' : 'steady' };
}

function housekeeperReview(period, bands) {
  const people = new Map();
  for (const report of state.reports) {
    if (!inGoalPeriod(report, period) || ![...HK_POINT_TYPES, 'guest_interaction'].includes(report.type)) continue;
    for (const entry of scoredEntries(report)) {
      if (!String(entry.hkName || '').trim()) continue;
      const guest = report.type === 'guest_interaction';
      // The inspection's own score: every scored item except the review-only ones (cleaning time).
      const score = guest ? average(itemScores(entry, INTERACTION_ITEMS)) : average(itemScores(entry, Object.keys(entry.scores || {}).filter((key) => !HK_REVIEW_ITEMS.includes(key))));
      if (score === null) continue;
      const key = nameKey(entry.hkName);
      const row = people.get(key) || { inspections: 0, failed: 0, inspectors: new Set(), timeline: [], areas: Object.fromEntries(HK_REVIEW_AREAS.map((area) => [area, []])), remarks: [] };
      row.inspections += 1;
      if (score < bands.failedBelow) row.failed += 1;
      row.inspectors.add(report.submittedBy);
      row.timeline.push({ date: report.date, score });
      const areas = guest ? { guestInteraction: score } : progressValues(report, entry);
      for (const area of HK_REVIEW_AREAS) if (Number.isFinite(areas[area])) row.areas[area].push(areas[area]);
      if (String(entry.remarks || '').trim()) row.remarks.push({ date: report.date, text: String(entry.remarks).trim().slice(0, 300), reportId: report.id, score: round1(score) });
      people.set(key, row);
    }
  }
  return currentRoster().map(({ name }) => {
    const row = people.get(nameKey(name)) || { inspections: 0, failed: 0, inspectors: new Set(), timeline: [], areas: Object.fromEntries(HK_REVIEW_AREAS.map((area) => [area, []])), remarks: [] };
    const yearAverage = round1(average(row.timeline.map((item) => item.score)));
    const areas = Object.fromEntries(HK_REVIEW_AREAS.map((area) => [area, { average: round1(average(row.areas[area])), count: row.areas[area].length }]));
    const failedShare = row.inspections ? row.failed / row.inspections : 0;
    const weakAreas = HK_REVIEW_AREAS.filter((area) => areas[area].average !== null && areas[area].average < bands.areaMinimum);
    const reasons = [];
    let band;
    if (row.inspections < bands.minInspections || row.inspectors.size < bands.minSupervisors) {
      band = 'not_enough';
      if (row.inspections < bands.minInspections) reasons.push(`${row.inspections} inspection${row.inspections === 1 ? '' : 's'} this year; at least ${bands.minInspections} are needed to judge fairly.`);
      if (row.inspectors.size < bands.minSupervisors) reasons.push(`Inspected by ${row.inspectors.size} supervisor${row.inspectors.size === 1 ? '' : 's'}; at least ${bands.minSupervisors} are needed so no single inspector decides.`);
    } else if (yearAverage < bands.belowAverage || failedShare >= bands.failedShare) {
      band = 'below';
      if (yearAverage < bands.belowAverage) reasons.push(`Year average ${yearAverage} is below ${bands.belowAverage}.`);
      if (failedShare >= bands.failedShare) reasons.push(`${row.failed} of ${row.inspections} inspections (${pct(failedShare)}) failed, scoring under ${bands.failedBelow}.`);
    } else if (yearAverage < bands.meetsAverage || weakAreas.length) {
      band = 'plan';
      if (yearAverage < bands.meetsAverage) reasons.push(`Year average ${yearAverage}; ${bands.meetsAverage} meets the standard.`);
      for (const area of weakAreas) reasons.push(`${REVIEW_AREA_LABELS[area]} averages ${areas[area].average}, below ${bands.areaMinimum}.`);
    } else {
      band = 'meets';
      reasons.push(`Year average ${yearAverage} with every area at ${bands.areaMinimum} or more.`);
    }
    return { kind: 'hk', key: name, name, band, reasons, inspections: row.inspections, inspectors: row.inspectors.size, average: yearAverage, failed: row.failed, failedShare: Number(failedShare.toFixed(2)), areas, trend: reviewTrend(row.timeline, 10), remarks: row.remarks.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5) };
  });
}

function supervisorReview(period, bands) {
  const passMark = IRP_PASS_MARK;
  const points = new Map(supervisorPoints(period).map((row) => [row.id, row.points]));
  const inPeriod = state.reports.filter((report) => inGoalPeriod(report, period));
  return state.users.filter((user) => user.role === 'supervisor' && user.active !== false).map((supervisor) => {
    const sessions = inPeriod.filter((report) => report.type === 'inspection_rate' && report.data?.supervisorId === supervisor.id);
    const timeline = sessions.flatMap((report) => scoredEntries(report).filter((entry) => scoreValues(entry).length).map((entry) => ({ date: report.date, score: round1(roomOn60(entry)), passed: sum(scoreValues(entry)) >= roomPassMark(entry) })));
    const rooms = timeline.length;
    const passed = timeline.filter((item) => item.passed).length;
    const roomAverage = round1(average(timeline.map((item) => item.score)));
    const passRate = rooms ? passed / rooms : 0;
    const reasons = [];
    let band;
    if (sessions.length < bands.minSessions || rooms < bands.minRooms) {
      band = 'not_enough';
      reasons.push(`${sessions.length} inspection session${sessions.length === 1 ? '' : 's'} and ${rooms} room${rooms === 1 ? '' : 's'} this year; at least ${bands.minSessions} sessions and ${bands.minRooms} rooms are needed to judge fairly.`);
    } else if (roomAverage < bands.belowAverage || passRate < bands.belowPassRate) {
      band = 'below';
      if (roomAverage < bands.belowAverage) reasons.push(`Room average ${roomAverage}/60 is below ${bands.belowAverage}/60.`);
      if (passRate < bands.belowPassRate) reasons.push(`${pct(passRate)} of rooms passed ${passMark}/60; under ${pct(bands.belowPassRate)}.`);
    } else if (roomAverage < bands.meetsAverage || passRate < bands.meetsPassRate) {
      band = 'plan';
      if (roomAverage < bands.meetsAverage) reasons.push(`Room average ${roomAverage}/60; ${bands.meetsAverage}/60 meets the standard.`);
      if (passRate < bands.meetsPassRate) reasons.push(`${pct(passRate)} of rooms passed ${passMark}/60; ${pct(bands.meetsPassRate)} meets the standard.`);
    } else {
      band = 'meets';
      reasons.push(`Room average ${roomAverage}/60 and ${pct(passRate)} of rooms passed ${passMark}/60.`);
    }
    // Context only, not part of the band: the app doesn't know each supervisor's shifts.
    const own = inPeriod.filter((report) => report.submittedBy === supervisor.id);
    return { kind: 'supervisor', key: supervisor.id, name: supervisor.name, band, reasons, sessions: sessions.length, rooms, passed, passRate: Number(passRate.toFixed(2)), passMark, average: roomAverage, points: points.get(supervisor.id) || 0, pointsTarget: POINTS_TARGET.supervisor, reportsFiled: own.filter((report) => report.type !== 'handover').length, handovers: own.filter((report) => report.type === 'handover').length, trend: reviewTrend(timeline, 50) };
  });
}

function contractReview(period) {
  const settings = reviewSettings();
  const bands = reviewBands();
  const withDecision = (row) => ({ ...row, decision: settings.decisions?.[reviewKey(period.startYear, row.kind, row.key)] || null });
  return { period, years: goalYears(), bands, defaults: REVIEW_BANDS, shareWithAssistants: Boolean(settings.shareWithAssistants), housekeepers: housekeeperReview(period, bands.hk).map(withDecision), supervisors: supervisorReview(period, bands.supervisor).map(withDecision) };
}

app.get('/api/contract-review', authMiddleware, requireReviewReader, (req, res) => {
  const year = Number(req.query.year);
  const review = contractReview(goalYears().includes(year) ? goalPeriod(year) : goalPeriod());
  return res.json({ ...review, canDecide: req.currentUser.role === 'manager' });
});

app.put('/api/contract-review/decision', authMiddleware, requireReviewOwner, (req, res) => {
  const { year, kind, key, decision } = req.body || {};
  if (!goalYears().includes(Number(year))) return res.status(400).json({ message: 'Choose a financial year with reports.' });
  if (!['hk', 'supervisor'].includes(kind) || typeof key !== 'string' || !key.trim()) return res.status(400).json({ message: 'Choose who the decision is about.' });
  if (kind === 'hk' && !currentRoster().some((row) => nameKey(row.name) === nameKey(key))) return res.status(400).json({ message: 'That housekeeper is not on the roster.' });
  if (kind === 'supervisor' && !state.users.some((user) => user.id === key && user.role === 'supervisor')) return res.status(400).json({ message: 'That supervisor was not found.' });
  if (!REVIEW_DECISIONS.includes(decision)) return res.status(400).json({ message: 'Choose a decision.' });
  const reason = String(req.body?.reason || '').trim();
  if (reason.length > 2000) return res.status(400).json({ message: 'Keep the reason under 2000 characters.' });
  if (['do_not_renew', 'renew_with_plan'].includes(decision) && !reason) return res.status(400).json({ message: 'Write the reason for this decision.' });
  const settings = reviewSettings();
  const id = reviewKey(Number(year), kind, key);
  const entry = { decision, reason, by: req.currentUser.id, byName: req.currentUser.name, at: new Date().toISOString() };
  // Every change is kept in the log (newest 1000), so earlier decisions and reasons can still be traced.
  saveReviewSettings({ decisions: { ...settings.decisions, [id]: entry }, log: [...(settings.log || []), { id, ...entry }].slice(-1000) });
  return res.json({ decision: entry });
});

app.put('/api/contract-review/settings', authMiddleware, requireReviewOwner, (req, res) => {
  const body = req.body || {};
  const changes = {};
  if (body.shareWithAssistants !== undefined) {
    if (typeof body.shareWithAssistants !== 'boolean') return res.status(400).json({ message: 'Sharing must be on or off.' });
    changes.shareWithAssistants = body.shareWithAssistants;
  }
  if (body.bands !== undefined) {
    const bands = reviewBands();
    for (const kind of ['hk', 'supervisor']) {
      for (const [field, value] of Object.entries(body.bands?.[kind] || {})) {
        const limits = REVIEW_BAND_LIMITS[kind][field];
        if (!limits) return res.status(400).json({ message: `Unknown band setting: ${field}.` });
        const number = Number(value);
        const [min, max, whole] = limits;
        if (!Number.isFinite(number) || number < min || number > max || (whole && !Number.isInteger(number))) return res.status(400).json({ message: `${field} must be ${whole ? 'a whole number ' : ''}between ${min} and ${max}.` });
        bands[kind][field] = number;
      }
    }
    if (bands.hk.belowAverage > bands.hk.meetsAverage || bands.supervisor.belowAverage > bands.supervisor.meetsAverage || bands.supervisor.belowPassRate > bands.supervisor.meetsPassRate) {
      return res.status(400).json({ message: '"Below standard" must be lower than "meets standard".' });
    }
    changes.bands = { ...bands, supervisorScale: IRP_SCALE };
  }
  const saved = saveReviewSettings(changes);
  return res.json({ shareWithAssistants: Boolean(saved.shareWithAssistants), bands: reviewBands() });
});

app.use((req, res) => {
  res.status(404).json({ message: 'Not found.' });
});

// Body-parser errors (oversized uploads, malformed JSON) otherwise come back as HTML pages.
app.use((error, req, res, next) => {
  if (error.type === 'entity.too.large') return res.status(413).json({ message: 'Upload is too large. Try fewer or smaller photos.' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ message: 'Invalid request body.' });
  // Any other unreadable body (bad compression, junk after a compressed body, unknown encoding) is the sender's fault:
  // answer it plainly instead of logging it as a server failure.
  if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) return res.status(error.status).json({ message: 'Invalid request body.' });
  console.error(error);
  return res.status(500).json({ message: 'Something went wrong on the server.' });
});

// Railway retires the old copy with SIGTERM on every deploy. Finish open requests and any backup in progress,
// close the database properly and exit normally, so a deploy isn't reported as a crash. Never hang longer than 8s.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: shutting down cleanly.`);
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    try { database.close(); } catch (error) { console.error('Closing the database failed:', error.message); }
    process.exitCode = 0; // let Node exit on its own once everything is closed
  };
  // Backstop: if something keeps the process alive, leave anyway (still a clean exit code).
  setTimeout(() => { finish(); process.exit(0); }, 8000).unref();
  Promise.resolve(backupRunning).catch(() => {}).finally(() => {
    io.close();
    server.close(() => finish());
    server.closeIdleConnections?.();
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default server;
