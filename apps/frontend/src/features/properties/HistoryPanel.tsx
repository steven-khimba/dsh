import { useState } from 'react';
import type { AuditCursor, AuditEvent, AuditValue } from '../../adapters/audit-client.js';
import type { PropertyClient } from '../../adapters/property-client.js';
import { errorMessage } from './internal.js';
import './property-history.css';

const label = (value: string): string => value
  .replaceAll('.', ' ').replaceAll('_', ' ').replace(/([a-z])([A-Z])/gu, '$1 $2')
  .replace(/\bId\b/gu, 'ID').replace(/^./u, character => character.toUpperCase());
function display(value: AuditValue | undefined): string {
  if (value === undefined) return 'not recorded';
  if (value === null) return 'empty';
  if (typeof value === 'string') return value || 'empty';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function Event({ value }: { readonly value: AuditEvent }) {
  const from = value.details?.['fromRevision']; const to = value.details?.['toRevision'];
  const revisions = typeof from === 'number' && typeof to === 'number' ? `Revision ${String(from)} → ${String(to)}` : undefined;
  return <li><header><strong>{label(value.action)}</strong><time dateTime={value.at}>{new Date(value.at).toLocaleString('en-IE')}</time></header>
    <small>Recorded by {value.actor}</small>
    {value.changes.length > 0 ? <dl>{value.changes.map(change => <div key={change.field}><dt>{label(change.field)}</dt><dd>{change.redacted ? 'Changed — value hidden for privacy' : <>{display(change.before)} <span aria-hidden="true">→</span> {display(change.after)}</>}</dd></div>)}</dl> : revisions ? <p>{revisions}</p> : null}
  </li>;
}

export function HistoryPanel({ client, propertyId }: { readonly client: PropertyClient; readonly propertyId: string }) {
  const [events, setEvents] = useState<readonly AuditEvent[]>([]); const [next, setNext] = useState<AuditCursor | null>(null);
  const [requested, setRequested] = useState(false); const [loading, setLoading] = useState(false); const [failure, setFailure] = useState<string>();
  const load = async (before?: AuditCursor) => {
    setLoading(true); setFailure(undefined);
    try { const page = await client.history(propertyId, before); setEvents(current => before ? [...current, ...page.items] : page.items); setNext(page.next); }
    catch (error) { setFailure(errorMessage(error)); } finally { setLoading(false); }
  };
  return <details className="property-panel property-history" onToggle={event => { if (event.currentTarget.open && !requested) { setRequested(true); load().catch(() => undefined); } }}><summary>Record history</summary><p>Changes to this property record, including who made them and when.</p>
    {failure ? <><p role="alert" className="property-error">{failure}</p><button type="button" className="button secondary" disabled={loading} onClick={() => { load(next ?? undefined).catch(() => undefined); }}>Try again</button></> : null}
    {events.length > 0 ? <ol>{events.map(value => <Event key={`${value.source}:${value.id}`} value={value} />)}</ol>
      : loading ? <p role="status">Loading record history…</p> : requested && !failure ? <p>No history has been recorded for this property.</p> : null}
    {next && !failure ? <button type="button" className="button secondary" disabled={loading} onClick={() => { load(next).catch(() => undefined); }}>Load earlier history</button> : null}
  </details>;
}
