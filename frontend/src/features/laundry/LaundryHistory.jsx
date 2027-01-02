import { useEffect, useState } from 'react';
import { PeriodPicker } from '../../components/PeriodPicker';
import { Empty } from '../../components/ui';
import { Icon } from '../../components/icons';
import { plural } from '../../lib/format';
import { periodRange, periodText } from '../../lib/period';
import { DeclinedList, StepList, itemList } from './BagParts';

// Guest laundry history: every bag logged in a period, with totals, a search and (managers, the laundry manager) an Excel
// copy. A bag belongs to the day it was logged. Tap a bag for each step, who did it and when.
const PAGE = 50;
const RESULT = { on_time: 'On time', late: 'Late', open: 'Not sent back yet', overdue: 'Overdue', declined: 'Sent back unwashed' };
const stamp = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

export function LaundryHistory({ request, saveExport, rules, tick = 0, setMessage = () => {} }) {
  const [when, setWhen] = useState({ period: 'this_month', from: '', to: '' });
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [onlyDeclined, setOnlyDeclined] = useState(false);
  const [open, setOpen] = useState(null);
  const [limit, setLimit] = useState(PAGE);
  const { from, to } = periodRange(when.period, when.from, when.to);
  useEffect(() => {
    let live = true;
    request(`/laundry/history?from=${from}&to=${to}`).then((result) => { if (live) { setData(result); setError(''); } }).catch((problem) => { if (live) setError(problem.message || 'Could not load the history.'); });
    return () => { live = false; };
  }, [from, to, tick]);
  useEffect(() => { setLimit(PAGE); }, [from, to, search, onlyDeclined]);

  const term = search.trim().toLowerCase();
  const people = (bag) => [bag.collectedBy, bag.deliveredBy, ...bag.history.map((row) => row.byName)].filter(Boolean).join(' ');
  const shown = (data?.bags || []).filter((bag) => (!onlyDeclined || bag.declinedPieces > 0) && (!term || `${bag.room} ${bag.number} ${bag.guestName || ''} ${bag.listNo || ''} ${people(bag)}`.toLowerCase().includes(term)));
  const totals = data?.totals;
  // Pieces declined per reason in the whole period, most first.
  const reasons = Object.entries((data?.bags || []).flatMap((bag) => bag.declined || []).reduce((sum, row) => ({ ...sum, [row.reason]: (sum[row.reason] || 0) + Object.values(row.items).reduce((a, b) => a + b, 0) }), {})).sort((a, b) => b[1] - a[1]);
  const label = periodText(when.period, when.from, when.to);

  const excel = async () => {
    setMessage('Preparing Excel export…');
    try {
      const { utils, write } = await import('xlsx');
      const book = utils.book_new();
      const summary = [['Guest laundry', label], ...(term ? [['Only bags matching', search.trim()]] : []), ...(onlyDeclined ? [['Only bags with declined pieces', '']] : []), [], ['Totals for the whole period', ''], ['Bags', totals.bags], ['Pieces', totals.pieces], ['Express', totals.express], ['Standard', totals.standard], ['Sent back on time', totals.onTime], ['Sent back late', totals.late], ['Not sent back yet', totals.open], ['Bags with declined pieces', totals.declinedBags], ['Pieces declined by the laundry', totals.declinedPieces], ...reasons.map(([key, count]) => [`   ${rules.declineReasons[key]}`, count])];
      const rows = shown.map((bag) => ({
        Bag: bag.number, Room: bag.room, Guest: bag.guestName || '', 'List no.': bag.listNo || '', Service: rules.services[bag.service] || bag.service, Speed: rules.speeds[bag.speed] || bag.speed, Pieces: bag.pieces, Items: itemList(bag.items), Declined: bag.declinedPieces || '', Notes: bag.notes || '',
        Status: bag.statusLabel, Result: RESULT[bag.result], 'Collected by': bag.collectedBy, 'Logged by': bag.createdByName, 'Logged at': stamp(bag.createdAt),
        'Received by': bag.receivedByName || '', 'Received at': stamp(bag.receivedAt), 'Due back': stamp(bag.dueAt),
        'Handed out by': bag.handedOutByName || '', 'Taken to room by': bag.deliveredBy || '', 'Sent back at': stamp(bag.returnedAt), 'Finished by': bag.returnedByName || ''
      }));
      const summarySheet = utils.aoa_to_sheet(summary); summarySheet['!cols'] = [{ wch: 28 }, { wch: 40 }];
      const bagSheet = utils.json_to_sheet(rows); bagSheet['!cols'] = [6, 8, 20, 10, 14, 10, 8, 50, 9, 26, 26, 16, 18, 18, 20, 18, 20, 20, 18, 18, 20, 18].map((wch) => ({ wch }));
      utils.book_append_sheet(book, summarySheet, 'Summary');
      utils.book_append_sheet(book, bagSheet, 'Bags');
      const declined = shown.flatMap((bag) => (bag.declined || []).map((row) => ({ Bag: bag.number, Room: bag.room, Pieces: Object.values(row.items).reduce((a, b) => a + b, 0), Items: itemList(row.items), Reason: rules.declineReasons[row.reason], Note: row.note, 'Declined by': row.byName, 'Declined at': stamp(row.at), 'Taken back by': bag.deliveredBy || '', 'Sent back at': stamp(bag.returnedAt) })));
      if (declined.length) { const sheet = utils.json_to_sheet(declined); sheet['!cols'] = [6, 8, 8, 30, 28, 34, 18, 20, 18, 20].map((wch) => ({ wch })); utils.book_append_sheet(book, sheet, 'Declined'); }
      await saveExport(new Blob([write(book, { bookType: 'xlsx', type: 'array' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `guest-laundry-${from || 'start'}-to-${to || 'today'}.xlsx`);
    } catch (problem) { setMessage(`Excel export failed: ${problem.message}`); }
  };

  return <section className="laundry-past">
    <div className="laundry-past-bar"><PeriodPicker {...when} onChange={setWhen} label="History period" /><span className="muted">{label}</span>
      {data?.canExport && <button type="button" className="secondary" disabled={!shown.length} onClick={excel}><Icon name="download" size={16} />Excel</button>}</div>
    {error ? <Empty text={error} /> : !data ? <Empty text="Loading the history…" /> : <>
      <div className="laundry-stats five">
        <div className="panel"><small>Bags</small><strong>{totals.bags}</strong><small className="muted">{plural(totals.pieces, 'piece')}</small></div>
        <div className="panel"><small>Express · Standard</small><strong>{totals.express} · {totals.standard}</strong><small className="muted">bags of each</small></div>
        <div className="panel"><small>Sent back on time</small><strong>{totals.onTime}</strong><small className="muted">{totals.onTime + totals.late ? `${Math.round((totals.onTime / (totals.onTime + totals.late)) * 100)}% of bags sent back` : 'none sent back yet'}</small></div>
        <div className={`panel ${totals.late ? 'late' : ''}`}><small>Sent back late</small><strong>{totals.late}</strong><small className="muted">{totals.open} not sent back yet</small></div>
        <div className="panel"><small>Declined</small><strong>{totals.declinedPieces}</strong><small className="muted">{totals.declinedBags ? `pieces in ${plural(totals.declinedBags, 'bag')}` : 'no pieces declined'}</small></div>
      </div>
      <section className="panel laundry-list">
        <label className="quick-search-field"><Icon name="search" size={18} /><input type="search" placeholder="Room, guest, list no. or person" aria-label="Search history" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        {(totals.declinedBags > 0 || onlyDeclined) && <div className="laundry-declined-bar"><button type="button" className="secondary" aria-pressed={onlyDeclined} onClick={() => setOnlyDeclined(!onlyDeclined)}>{onlyDeclined ? 'Show all bags' : 'Show only declined'}</button><small className="muted">{reasons.map(([key, count]) => `${rules.declineReasons[key]}: ${count}`).join(' · ')}</small></div>}
        {(term || onlyDeclined) && <small className="muted">{shown.length} of {plural(totals.bags, 'bag')}</small>}
        {shown.length ? <div className="laundry-past-list">{shown.slice(0, limit).map((bag) => <article key={bag.id} className="laundry-past-row">
          <button type="button" aria-expanded={open === bag.id} onClick={() => setOpen(open === bag.id ? null : bag.id)}>
            <span className="laundry-past-main"><b>Room {bag.room}</b><small>{bag.guestName ? `${bag.guestName} · ` : ''}bag {bag.number} · {stamp(bag.createdAt)} · {rules.services[bag.service]} · {plural(bag.pieces, 'piece')}</small></span>
            {bag.speed === 'express' && <span className="laundry-speed express">Express</span>}
            {bag.declinedPieces > 0 && bag.result !== 'declined' && <span className="laundry-result declined">{bag.declinedPieces} declined</span>}
            <span className={`laundry-result ${bag.result}`}>{RESULT[bag.result]}</span>
          </button>
          {open === bag.id && <div className="laundry-past-detail"><p className="laundry-items"><b>{plural(bag.pieces, 'piece')}</b>: {itemList(bag.items)}{bag.listNo ? ` · list no. ${bag.listNo}` : ''}</p>{bag.notes && <p className="laundry-note">“{bag.notes}”</p>}<DeclinedList bag={bag} rules={rules} />{bag.dueAt && <p className="laundry-items">Due back {stamp(bag.dueAt)}{bag.returnedAt ? ` · ${bag.sentToRoom ? 'sent to room' : 'returned'} ${stamp(bag.returnedAt)}` : ''}</p>}<StepList bag={bag} rules={rules} /></div>}
        </article>)}</div> : <Empty text={term || onlyDeclined ? 'No bag matches in this period. Try a longer period, like All time.' : 'No guest bags in this period.'} />}
        {shown.length > limit && <button type="button" className="text" onClick={() => setLimit(limit + PAGE)}>Show more ({shown.length - limit} left)</button>}
      </section>
    </>}
  </section>;
}
