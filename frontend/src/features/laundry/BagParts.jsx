// Shared by the live Guest laundry list and its history.
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const when = (iso) => { const date = new Date(iso); const today = new Date(); const sameDay = date.toDateString() === today.toDateString(); return sameDay ? time(iso) : `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time(iso)}`; };
export const itemList = (items) => Object.entries(items || {}).map(([name, count]) => `${count} ${name}`).join(', ');

// Every step of a bag: who did it and when.
export function StepList({ bag, rules }) {
  return <ol className="laundry-history">{bag.history.map((row, index) => <li key={index}><span>{rules.steps[row.step]}</span><small>{when(row.at)} · {row.step === 'collected' ? `by ${row.hkName}${row.byName !== row.hkName ? ` (logged by ${row.byName})` : ''}` : ['out', 'sent'].includes(row.step) ? `${row.byName} → ${row.hkName}` : row.byName}{row.note ? ` · ${row.note}` : ''}</small></li>)}</ol>;
}
