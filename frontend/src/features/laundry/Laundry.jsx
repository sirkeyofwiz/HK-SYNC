import { useEffect, useMemo, useRef, useState } from 'react';
import { Empty } from '../../components/ui';
import { Icon } from '../../components/icons';
import { plural } from '../../lib/format';
import { DeclinedList, StepList, itemList, when } from './BagParts';
import { LaundryHistory } from './LaundryHistory';

// Guest laundry: log a guest bag when it leaves the room, then each step until it is back in the room, with who did it
// and when. Express is due back 4 hours after the laundry receives it, Standard 24 hours.
const NEXT = { collected: ['received'], received: ['washing', 'ready'], washing: ['ready'], ready: ['sent'], out: ['returned'] };
const STEP_BUTTON = { received: 'Received at laundry', washing: 'Start washing', ready: 'Ready', sent: 'Give to housekeeper for the room', returned: 'Returned to guest' };
const TABS = [['open', 'All open'], ['overdue', 'Overdue'], ['collected', 'On the way'], ['received', 'At laundry'], ['washing', 'Washing'], ['ready', 'Ready'], ['out', 'Out for delivery'], ['returned', 'Sent to room']];
// "Out for delivery" is only for bags handed out before that step and "Returned" were joined; it shows while there are any.
const emptyForm = () => ({ room: '', guestName: '', listNo: '', speed: 'standard', stage: 'collected', collectedBy: '', items: {}, notes: '' });
const span = (ms) => { const minutes = Math.max(1, Math.round(Math.abs(ms) / 60000)); return minutes < 60 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${Math.round(minutes / 1440)} days`; };
const isToday = (iso) => iso && new Date(iso).toDateString() === new Date().toDateString();

function Due({ bag, now }) {
  if (bag.status === 'returned') return <span className="laundry-due done">{bag.sentToRoom ? 'Sent' : 'Returned'} {when(bag.returnedAt)}</span>;
  if (!bag.dueAt) return <span className="laundry-due">On the way to the laundry</span>;
  const left = Date.parse(bag.dueAt) - now;
  return <span className={`laundry-due ${left < 0 ? 'late' : left < 2 * 60 * 60 * 1000 ? 'soon' : ''}`}>{left < 0 ? `Overdue by ${span(left)}` : `Due ${when(bag.dueAt)} · in ${span(left)}`}</span>;
}

// The hotel's laundry list: who it is for, the service, then + / − for each piece. What is chosen is listed below it. A
// piece without that service (N/A on the paper) does not show.
function ItemPicker({ items, rules, setItems }) {
  const [section, setSection] = useState(rules.list[0].section);
  const [service, setService] = useState(Object.keys(rules.listServices)[0]);
  const add = (key, by) => setItems((current) => { const next = { ...current, [key]: Math.max(0, Math.min(200, (current[key] || 0) + by)) }; if (!next[key]) delete next[key]; return next; });
  const chosen = Object.entries(items).filter(([, count]) => count > 0);
  const inSection = (part) => part.items.reduce((sum, item) => sum + Object.values(item.options).reduce((all, key) => all + (items[key] || 0), 0), 0);
  const counter = (key, label) => <><button type="button" className="secondary" aria-label={`One less ${label}`} disabled={!items[key]} onClick={() => add(key, -1)}>−</button><b>{items[key] || 0}</b><button type="button" className="secondary" aria-label={`One more ${label}`} onClick={() => add(key, 1)}>+</button></>;
  return <div className="laundry-picker">
    <div className="segmented" role="group" aria-label="Who the pieces are for">{rules.list.map((part) => <button type="button" key={part.section} aria-pressed={section === part.section} className={section === part.section ? 'active' : ''} onClick={() => setSection(part.section)}>{part.section}{inSection(part) ? <span className="tab-count">{inSection(part)}</span> : null}</button>)}</div>
    <div className="segmented" role="group" aria-label="Service">{Object.entries(rules.listServices).map(([key, label]) => <button type="button" key={key} aria-pressed={service === key} className={service === key ? 'active' : ''} onClick={() => setService(key)}>{label}</button>)}</div>
    <div className="laundry-counts one laundry-list-pieces">{rules.list.find((part) => part.section === section).items.filter((item) => item.options[service]).map((item) => { const key = item.options[service]; return <div className={`laundry-count ${items[key] ? 'chosen' : ''}`} key={key}><span>{item.name}</span>{counter(key, key)}</div>; })}</div>
    {chosen.length > 0 && <div className="laundry-chosen"><p className="laundry-label">Chosen pieces</p>
      <div className="laundry-counts one">{chosen.map(([key]) => <div className="laundry-count chosen" key={key}><span>{key}</span>{counter(key, `${key}, chosen`)}</div>)}</div>
    </div>}
  </div>;
}

// The + / − counters for pieces in a bag, up to `max` ({ "Shirt": 2 }) of each (used when declining).
function ItemCounts({ items, setItems, max }) {
  const most = (item) => max[item];
  const count = (item, by) => setItems((current) => ({ ...current, [item]: Math.max(0, Math.min(most(item), (current[item] || 0) + by)) }));
  return <div className="laundry-counts one">{Object.keys(max).map((item) => <div className="laundry-count" key={item}><span>{item}<small className="muted"> of {max[item]}</small></span><button type="button" className="secondary" aria-label={`One less ${item}`} disabled={!items[item]} onClick={() => count(item, -1)}>−</button><b>{items[item] || 0}</b><button type="button" className="secondary" aria-label={`One more ${item}`} disabled={(items[item] || 0) >= most(item)} onClick={() => count(item, 1)}>+</button></div>)}</div>;
}

// Correct a bag that was logged wrong: room, service, Standard/Express, housekeeper, items, note.
function EditBag({ bag, rules, save, cancel }) {
  const [form, setForm] = useState(() => ({ room: bag.room, guestName: bag.guestName || '', listNo: bag.listNo || '', speed: bag.speed, collectedBy: bag.collectedBy, items: { ...bag.items }, notes: bag.notes || '' }));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  const total = Object.values(form.items).reduce((sum, value) => sum + value, 0);
  const submit = async (event) => {
    event.preventDefault(); setError('');
    if (!total) return setError('Count at least one item in the bag.');
    setSaving(true);
    try { await save(form); } catch (problem) { setError(problem.message || 'Could not save the changes.'); setSaving(false); }
  };
  return <form className="laundry-edit" onSubmit={submit}>
    <p className="kicker">EDIT BAG {bag.number}</p>
    <div className="laundry-form-row">
      <label>Room<input inputMode="numeric" value={form.room} onChange={(e) => set('room', e.target.value)} required /></label>
      <label>Laundry list no.<input inputMode="numeric" maxLength={20} value={form.listNo} onChange={(e) => set('listNo', e.target.value)} /></label>
    </div>
    <label>Guest name<input autoComplete="off" maxLength={80} value={form.guestName} onChange={(e) => set('guestName', e.target.value)} /></label>
    <div className="segmented laundry-speed-pick" role="group" aria-label="Speed">{Object.entries(rules.speeds).map(([key, label]) => <button type="button" key={key} aria-pressed={form.speed === key} className={form.speed === key ? 'active' : ''} onClick={() => set('speed', key)}>{label}</button>)}</div>
    <label>Housekeeper who brought it from the room<input list="laundry-hk" value={form.collectedBy} onChange={(e) => set('collectedBy', e.target.value)} required /></label>
    <p className="laundry-label">Items in the bag <b>{total ? `· ${plural(total, 'piece')}` : ''}</b></p>
    <ItemPicker items={form.items} rules={rules} setItems={(update) => setForm((current) => ({ ...current, items: update(current.items) }))} />
    <label>Note<textarea rows={2} value={form.notes} onChange={(e) => set('notes', e.target.value)} /></label>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="laundry-actions"><button className="primary" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button><button type="button" className="secondary" onClick={cancel} disabled={saving}>Cancel</button></div>
  </form>;
}

// The laundry refuses some pieces, or the whole bag: which ones and why. They go back to the room with the bag.
function DeclineForm({ bag, rules, save, cancel }) {
  const left = Object.fromEntries(Object.entries(bag.items).map(([name, count]) => [name, count - (bag.declined || []).reduce((sum, row) => sum + (row.items[name] || 0), 0)]).filter(([, count]) => count > 0));
  const [items, setItems] = useState({});
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const total = Object.values(items).reduce((sum, value) => sum + value, 0);
  const submit = async (event) => {
    event.preventDefault(); setError('');
    if (!total) return setError('Choose at least one piece to decline.');
    setSaving(true);
    try { await save({ items, reason, note }); } catch (problem) { setError(problem.message || 'Could not save.'); setSaving(false); }
  };
  return <form className="laundry-edit laundry-decline" onSubmit={submit}>
    <div className="laundry-decline-head"><p className="kicker">WHICH PIECES DOES THE LAUNDRY DECLINE?</p><button type="button" className="text" onClick={() => setItems({ ...left })}>Whole bag</button></div>
    <ItemCounts items={items} setItems={setItems} max={left} />
    <label>Reason<select value={reason} onChange={(e) => setReason(e.target.value)} required><option value="">Choose the reason</option>{Object.entries(rules.declineReasons).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
    <label>Note{reason === 'other' ? '' : ' (optional)'}<textarea rows={2} maxLength={200} placeholder="e.g. hole in the left sleeve" value={note} onChange={(e) => setNote(e.target.value)} required={reason === 'other'} /></label>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="laundry-actions"><button className="primary" disabled={saving}>{saving ? 'Saving…' : total ? `Decline ${plural(total, 'piece')}` : 'Decline'}</button><button type="button" className="secondary" onClick={cancel} disabled={saving}>Cancel</button></div>
  </form>;
}

function BagCard({ bag, rules, now, focused, act, remove, update, decline, undoDecline, canDelete, meId }) {
  const [hkName, setHkName] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [declining, setDeclining] = useState(false);
  const ref = useRef(null);
  useEffect(() => { if (focused && ref.current) ref.current.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, [focused]);
  const step = async (to) => { setBusy(true); try { await act(bag, to, hkName); setHkName(''); } finally { setBusy(false); } };
  const needsName = (to) => to === 'sent' || (to === 'returned' && !bag.handedOutAt);
  const next = NEXT[bag.status] || [];
  // Anyone on Guest laundry can correct an open bag; managers can also correct or delete one already returned.
  // Laundry staff and supervisors can delete only a bag they logged that the laundry has not received yet.
  const deletable = canDelete || (bag.createdById === meId && !bag.receivedAt);
  const editable = canDelete || bag.status !== 'returned';
  const atHand = !['out', 'returned'].includes(bag.status);
  if (editing) return <article ref={ref} className="laundry-bag editing"><EditBag bag={bag} rules={rules} cancel={() => setEditing(false)} save={async (form) => { await update(bag, form); setEditing(false); }} /></article>;
  return <article ref={ref} className={`laundry-bag ${bag.overdue ? 'late' : ''} ${focused ? 'focused' : ''}`}>
    <div className="laundry-bag-head">
      <div><b>Room {bag.room}</b> <small className="muted">· {bag.guestName ? `${bag.guestName} · ` : ''}bag {bag.number}{bag.listNo ? ` · list no. ${bag.listNo}` : ''}</small></div>
      <span className={`laundry-speed ${bag.speed}`}>{bag.speed === 'express' ? <><Icon name="alert" size={14} />Express</> : 'Standard'}</span>
    </div>
    <p className="laundry-items">{rules.services[bag.service]} · <b>{plural(bag.pieces, 'piece')}</b>: {itemList(bag.items)}</p>
    {bag.notes && <p className="laundry-note">“{bag.notes}”</p>}
    <DeclinedList bag={bag} rules={rules} undo={(row) => atHand && (canDelete || row.byId === meId) ? () => undoDecline(bag, row) : null} />
    <div className="laundry-status"><span className={`laundry-step ${bag.allDeclined ? 'declined' : bag.status}`}>{bag.statusLabel}</span><Due bag={bag} now={now} /></div>
    <StepList bag={bag} rules={rules} />
    {declining && <DeclineForm bag={bag} rules={rules} cancel={() => setDeclining(false)} save={async (form) => { await decline(bag, form); setDeclining(false); }} />}
    {next.length > 0 && !declining && <div className="laundry-actions">
      {next.some(needsName) && <input list="laundry-hk" placeholder={bag.status === 'ready' ? 'Housekeeper taking it to the room' : 'Housekeeper who took it to the room'} aria-label="Housekeeper" value={hkName} onChange={(e) => setHkName(e.target.value)} />}
      {next.map((to, index) => <button type="button" key={to} className={index === next.length - 1 ? 'primary' : 'secondary'} disabled={busy || (needsName(to) && !hkName.trim())} onClick={() => step(to)}>{STEP_BUTTON[to]}</button>)}
    </div>}
    {(editable || deletable) && <div className="laundry-manage">
      {bag.editedAt && <small className="muted">Edited by {bag.editedByName} · {when(bag.editedAt)}</small>}
      {editable && <button type="button" className="text laundry-edit-button" onClick={() => setEditing(true)}><Icon name="edit" size={15} />Edit</button>}
      {atHand && !bag.allDeclined && !declining && <button type="button" className="text laundry-edit-button" onClick={() => setDeclining(true)}><Icon name="alert" size={15} />Decline pieces</button>}
      {deletable && <button type="button" className="text laundry-delete" onClick={() => remove(bag)}><Icon name="trash" size={15} />Delete</button>}
    </div>}
  </article>;
}

function NewBag({ rules, create }) {
  const [form, setForm] = useState(emptyForm);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  const total = Object.values(form.items).reduce((sum, value) => sum + value, 0);
  const submit = async (event) => {
    event.preventDefault(); setError('');
    if (!total) return setError('Count at least one item in the bag.');
    setSaving(true);
    try { await create(form); setForm(emptyForm()); } catch (problem) { setError(problem.message || 'Could not save the bag.'); } finally { setSaving(false); }
  };
  return <form className="panel laundry-form" onSubmit={submit}>
    <div className="panel-title"><div><p className="kicker">LOG A BAG</p><h3>New guest bag</h3></div></div>
    <div className="laundry-form-row">
      <label>Room<input inputMode="numeric" placeholder="214" value={form.room} onChange={(e) => set('room', e.target.value)} required /></label>
      <label>Laundry list no. (optional)<input inputMode="numeric" maxLength={20} placeholder="4245" value={form.listNo} onChange={(e) => set('listNo', e.target.value)} /></label>
    </div>
    <label>Guest name (optional)<input autoComplete="off" maxLength={80} value={form.guestName} onChange={(e) => set('guestName', e.target.value)} /></label>
    <p className="laundry-label">Standard or Express?</p>
    <div className="segmented laundry-speed-pick" role="group" aria-label="Speed">{Object.entries(rules.speeds).map(([key, label]) => <button type="button" key={key} aria-pressed={form.speed === key} className={form.speed === key ? 'active' : ''} onClick={() => set('speed', key)}>{label}<small> · back in {rules.dueHours[key]} h</small></button>)}</div>
    <p className="laundry-label">Where is the bag now?</p>
    <div className="segmented" role="group" aria-label="Where is the bag now">{[['collected', 'Collected from room'], ['received', 'Received at laundry']].map(([key, label]) => <button type="button" key={key} aria-pressed={form.stage === key} className={form.stage === key ? 'active' : ''} onClick={() => set('stage', key)}>{label}</button>)}</div>
    <label>Housekeeper who brought it from the room<input list="laundry-hk" placeholder="Name" value={form.collectedBy} onChange={(e) => set('collectedBy', e.target.value)} required /></label>
    <p className="laundry-label">Items in the bag <b>{total ? `· ${plural(total, 'piece')}` : ''}</b></p>
    <ItemPicker items={form.items} rules={rules} setItems={(update) => setForm((current) => ({ ...current, items: update(current.items) }))} />
    <label>Note (optional)<textarea rows={2} placeholder="e.g. stain on the white shirt, no starch" value={form.notes} onChange={(e) => set('notes', e.target.value)} /></label>
    {error && <p className="error-text" role="alert">{error}</p>}
    <button className="primary" disabled={saving}><Icon name="plus" />{saving ? 'Saving…' : 'Log bag'}</button>
  </form>;
}

// Correct a handover already sent. The open bags kept with it do not change.
function EditHandover({ row, data, request, done, cancel }) {
  const [form, setForm] = useState({ shift: row.shift, toId: row.toId || '', notes: row.notes || '' });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const people = data.staff.filter((person) => person.id !== row.fromId);
  const submit = async (event) => {
    event.preventDefault(); setError(''); setSaving(true);
    try { await request(`/laundry/handovers/${row.id}`, { method: 'PATCH', body: JSON.stringify({ shift: form.shift, notes: form.notes, ...(form.toId ? { toId: form.toId } : {}) }) }); await done(); } catch (problem) { setError(problem.message || 'Could not save the changes.'); setSaving(false); }
  };
  return <form className="laundry-handover-form editing" onSubmit={submit}>
    <label>Shift<select value={form.shift} onChange={(e) => setForm({ ...form, shift: e.target.value })}>{Object.entries(data.rules.shifts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
    <label>To<select value={form.toId} onChange={(e) => setForm({ ...form, toId: e.target.value })}>{!people.some((person) => person.id === row.toId) && <option value={row.toId || ''}>{row.toName}</option>}{people.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
    <label className="wide">Notes<textarea rows={3} maxLength={1000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></label>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="laundry-actions"><button className="primary" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button><button type="button" className="secondary" onClick={cancel} disabled={saving}>Cancel</button></div>
  </form>;
}

function Handovers({ data, me, request, reload }) {
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({ shift: 'morning', toId: '', notes: '' });
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const others = data.staff.filter((person) => person.id !== me.id);
  const openBags = data.bags.filter((bag) => bag.status !== 'returned').length;
  const submit = async (event) => {
    event.preventDefault(); setError('');
    try { await request('/laundry/handovers', { method: 'POST', body: JSON.stringify(form) }); setForm({ shift: form.shift, toId: '', notes: '' }); reload(); } catch (problem) { setError(problem.message); }
  };
  return <section className="panel laundry-handovers">
    <div className="panel-title"><div><p className="kicker">LAUNDRY SHIFT HANDOVER</p><h3>Hand over to the next shift</h3><small className="muted">The {plural(openBags, 'open bag')} at this moment go with the handover.</small></div></div>
    {me.role === 'laundry' && <form className="laundry-handover-form" onSubmit={submit}>
      <label>Shift<select value={form.shift} onChange={(e) => setForm({ ...form, shift: e.target.value })}>{Object.entries(data.rules.shifts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <label>To<select value={form.toId} onChange={(e) => setForm({ ...form, toId: e.target.value })} required><option value="">Choose who takes over</option>{others.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      <label className="wide">Notes<textarea rows={2} placeholder="Anything the next shift must know" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></label>
      {error && <p className="error-text" role="alert">{error}</p>}
      <button className="primary">Hand over</button>
    </form>}
    {data.handovers.length ? <div className="laundry-handover-list">{data.handovers.map((row) => <div key={row.id} className="laundry-handover">
      <button type="button" className="text" onClick={() => setOpen(open === row.id ? null : row.id)} aria-expanded={open === row.id}><b>{row.fromName} → {row.toName}</b><small className="muted"> · {data.rules.shifts[row.shift]} · {when(row.createdAt)} · {plural(row.bags.length, 'open bag')}</small></button>
      {editing === row.id ? <EditHandover row={row} data={data} request={request} cancel={() => setEditing(null)} done={async () => { await reload(); setEditing(null); }} /> : <>
        {row.notes && <p className="laundry-note">“{row.notes}”</p>}
        {(row.editedAt || row.fromId === me.id || data.canDelete) && <div className="laundry-handover-tools">
          {row.editedAt && <small className="muted">Edited by {row.editedByName} · {when(row.editedAt)}</small>}
          {(row.fromId === me.id || data.canDelete) && <button type="button" className="text laundry-edit-button" onClick={() => setEditing(row.id)}><Icon name="edit" size={15} />Edit</button>}
        </div>}
      </>}
      {open === row.id && <ul>{row.bags.map((bag) => <li key={bag.id}>Room {bag.room} · bag {bag.number} · {bag.speed === 'express' ? 'Express' : 'Standard'} · {plural(bag.pieces, 'piece')}{bag.declinedPieces ? ` (${bag.declinedPieces} declined)` : ''} · {bag.statusLabel || data.rules.steps[bag.status]}</li>)}{!row.bags.length && <li className="muted">No open bags.</li>}</ul>}
    </div>)}</div> : <Empty text="No laundry handovers in the last two weeks." />}
  </section>;
}

export function Laundry({ request, saveExport, me, roster = [], tick = 0, focusId = null, setMessage = () => {} }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [view, setView] = useState('now'); // now | history
  const [tab, setTab] = useState('open');
  const [search, setSearch] = useState('');
  const [now, setNow] = useState(Date.now());
  const load = () => request('/laundry').then((result) => { setData(result); setError(''); }).catch((problem) => setError(problem.message || 'Could not load Guest laundry.'));
  useEffect(() => { load(); }, [tick]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30 * 1000); return () => clearInterval(timer); }, []);
  useEffect(() => { if (focusId) { setView('now'); setTab('open'); setSearch(''); } }, [focusId]);
  const bags = data?.bags || [];
  const counts = useMemo(() => Object.fromEntries(TABS.map(([key]) => [key, bags.filter((bag) => key === 'open' ? bag.status !== 'returned' : key === 'overdue' ? bag.overdue : bag.status === key).length])), [bags]);
  if (error && !data) return <><div className="heading"><div><h2>Guest laundry</h2></div></div><Empty text={error} /></>;
  if (!data) return <><div className="heading"><div><h2>Guest laundry</h2></div></div><Empty text="Loading Guest laundry…" /></>;
  const open = bags.filter((bag) => bag.status !== 'returned');
  const term = search.trim().toLowerCase();
  const shown = bags.filter((bag) => (tab === 'open' ? bag.status !== 'returned' : tab === 'overdue' ? bag.overdue : bag.status === tab) && (!term || `${bag.room} ${bag.number} ${bag.guestName || ''} ${bag.listNo || ''} ${bag.collectedBy} ${bag.deliveredBy || ''}`.toLowerCase().includes(term)))
    .sort((a, b) => (tab === 'returned' ? String(b.returnedAt).localeCompare(String(a.returnedAt)) : (Number(b.overdue) - Number(a.overdue)) || (a.speed === b.speed ? 0 : a.speed === 'express' ? -1 : 1) || String(a.dueAt || '9').localeCompare(String(b.dueAt || '9'))));
  const create = async (form) => { const result = await request('/laundry/bags', { method: 'POST', body: JSON.stringify(form) }); setMessage(`Bag ${result.bag.number} for room ${result.bag.room} logged.`); await load(); };
  const act = async (bag, to, hkName) => { try { await request(`/laundry/bags/${bag.id}/step`, { method: 'POST', body: JSON.stringify({ to, hkName }) }); await load(); } catch (problem) { setMessage(problem.message); } };
  const remove = async (bag) => { if (!window.confirm(`Delete bag ${bag.number} for room ${bag.room}? It will no longer show in Guest laundry.`)) return; try { await request(`/laundry/bags/${bag.id}`, { method: 'DELETE' }); setMessage(`Bag ${bag.number} for room ${bag.room} deleted.`); await load(); } catch (problem) { setMessage(problem.message); } };
  const update = async (bag, form) => { const result = await request(`/laundry/bags/${bag.id}`, { method: 'PATCH', body: JSON.stringify(form) }); setMessage(`Bag ${result.bag.number} for room ${result.bag.room} updated.`); await load(); };
  const decline = async (bag, form) => { await request(`/laundry/bags/${bag.id}/decline`, { method: 'POST', body: JSON.stringify(form) }); setMessage(`Declined laundry saved for room ${bag.room}. Everyone on Guest laundry has been told.`); await load(); };
  const undoDecline = async (bag, row) => { if (!window.confirm(`Cancel this decline? The laundry will do ${itemList(row.items)} for room ${bag.room} after all.`)) return; try { await request(`/laundry/bags/${bag.id}/decline/${row.id}`, { method: 'DELETE' }); await load(); } catch (problem) { setMessage(problem.message); } };
  const dueSoon = open.filter((bag) => bag.dueAt && !bag.overdue && Date.parse(bag.dueAt) - now < 2 * 60 * 60 * 1000).length;
  const returnedToday = bags.filter((bag) => bag.status === 'returned' && isToday(bag.returnedAt));
  return <div className="laundry">
    <datalist id="laundry-hk">{roster.map((name) => <option key={name} value={name} />)}</datalist>
    <div className="heading"><div><h2>Guest laundry</h2><p className="muted">Every guest bag from the room to the laundry and back: who handled it and when. Express is due back {data.rules.dueHours.express} hours after the laundry receives it, Standard {data.rules.dueHours.standard} hours. Reminders every {data.rules.remindMinutes.express} min (Express) or {data.rules.remindMinutes.standard} min (Standard) until it is given to a housekeeper for the room.</p></div></div>
    <div className="segmented laundry-view" role="tablist" aria-label="Guest laundry">{[['now', 'Now'], ['history', 'History']].map(([key, label]) => <button type="button" role="tab" key={key} aria-selected={view === key} className={view === key ? 'active' : ''} onClick={() => setView(key)}>{label}</button>)}</div>
    {view === 'history' ? <LaundryHistory request={request} saveExport={saveExport} rules={data.rules} tick={tick} setMessage={setMessage} /> : <>
    <div className="laundry-stats">
      <div className="panel"><small>Open bags</small><strong>{open.length}</strong><small className="muted">{plural(open.reduce((sum, bag) => sum + bag.pieces, 0), 'piece')}</small></div>
      <div className={`panel ${counts.overdue ? 'late' : ''}`}><small>Overdue</small><strong>{counts.overdue}</strong><small className="muted">{dueSoon} due in the next 2 hours</small></div>
      <div className="panel"><small>At the laundry</small><strong>{counts.received + counts.washing + counts.ready}</strong><small className="muted">Ready: {counts.ready}</small></div>
      <div className="panel"><small>Sent to room today</small><strong>{returnedToday.length}</strong><small className="muted">{plural(returnedToday.reduce((sum, bag) => sum + bag.pieces, 0), 'piece')}</small></div>
    </div>
    <div className="laundry-grid">
      <NewBag rules={data.rules} create={create} />
      <section className="panel laundry-list">
        <div className="segmented laundry-tabs" role="tablist" aria-label="Bags">{TABS.filter(([key]) => key !== 'out' || counts.out > 0 || tab === 'out').map(([key, label]) => <button type="button" role="tab" key={key} aria-selected={tab === key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>{label} <span className="tab-count">{counts[key]}</span></button>)}</div>
        <label className="quick-search-field"><Icon name="search" size={18} /><input type="search" placeholder="Room, guest, list no. or housekeeper" aria-label="Search bags" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        {shown.length ? <div className="laundry-bags">{shown.map((bag) => <BagCard key={bag.id} bag={bag} rules={data.rules} now={now} focused={bag.id === focusId} act={act} remove={remove} update={update} decline={decline} undoDecline={undoDecline} canDelete={data.canDelete} meId={me.id} />)}</div>
          : <Empty text={tab === 'open' && !term ? 'No guest bags right now. Log one when you collect it from a room.' : 'No bags here.'} />}
      </section>
    </div>
    <Handovers data={data} me={me} request={request} reload={load} />
    </>}
  </div>;
}
