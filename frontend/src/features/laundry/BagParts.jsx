// Shared by the live Guest laundry list and its history.
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const when = (iso) => { const date = new Date(iso); const today = new Date(); const sameDay = date.toDateString() === today.toDateString(); return sameDay ? time(iso) : `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time(iso)}`; };
export const itemList = (items) => Object.entries(items || {}).map(([name, count]) => `${count} ${name}`).join(', ');

// What the laundry declined in a bag, why and by whom; `undo(row)` gives the click for a Cancel button, or null.
export function DeclinedList({ bag, rules, undo = () => null }) {
  if (!bag.declined?.length) return null;
  return <ul className="laundry-declined">{bag.declined.map((row) => { const cancel = undo(row); return <li key={row.id}><span><b>Declined: {itemList(row.items)}</b> · {rules.declineReasons[row.reason]}{row.note ? ` · “${row.note}”` : ''}<small> {row.byName}, {when(row.at)}</small></span>{cancel && <button type="button" className="text" onClick={cancel}>Undo</button>}</li>; })}</ul>;
}

// Every step of a bag: who did it and when.
export function StepList({ bag, rules }) {
  return <ol className="laundry-history">{bag.history.map((row, index) => <li key={index}><span>{rules.steps[row.step]}</span><small>{when(row.at)} · {row.step === 'collected' ? `by ${row.hkName}${row.byName !== row.hkName ? ` (logged by ${row.byName})` : ''}` : ['out', 'sent'].includes(row.step) ? `${row.byName} → ${row.hkName}` : row.byName}{row.note ? ` · ${row.note}` : ''}</small></li>)}</ol>;
}
