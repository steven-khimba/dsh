import { useEffect, useRef, useState } from 'react';
import type { ActivityItem, LinkedRecord, MergeProposal, PartyRecord, PeopleClient, PrivacyReceipt, RelationshipData, RelationshipItem, RelationshipRecord, StaffMember } from '../../adapters/people-client.js';
import type { AuditCursor, AuditEvent, AuditValue } from '../../adapters/audit-client.js';
import { peopleRecordName } from '../../adapters/people-client.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { errorMessage, idempotencyFor, linkedRecordHash, localDateToday } from './model.js';
import { isPreviewableDocument, openDocumentPreview } from '../../shared/document-preview.js';

export const relationshipRoleNames: Readonly<Record<string, string>> = { owner: 'Owner', landlord: 'Landlord', occupier: 'Occupier', tenant: 'Tenant', seller: 'Seller', purchaser: 'Purchaser', applicant: 'Applicant', guarantor: 'Guarantor', representative: 'Representative', director: 'Director', solicitor: 'Solicitor', executor: 'Executor', authorised_agent: 'Authorised agent' };
const roleNames = relationshipRoleNames;
const partyRoles = ['representative', 'director', 'solicitor', 'executor', 'authorised_agent'] as const;
const propertyRoles = ['owner', 'landlord', 'occupier', 'tenant', 'applicant'] as const;
const allRoles = Object.keys(roleNames);
const activityNames: Readonly<Record<string, string>> = { saved_note: 'Shared note', call: 'Call', enquiry_event: 'Enquiry', viewing_event: 'Viewing', offer_event: 'Offer', task_event: 'Task', record_change: 'Record change' };
const nullable = (value: string): string | null => value.trim() || null;
const candidateName = (record: PartyRecord | LinkedRecord): string => record.kind !== 'property' && 'revision' in record ? peopleRecordName(record) : record.name;
interface ReadFailure { readonly message: string; readonly after?: string }

const auditAction = (value: string): string => value
  .replaceAll('.', ' ').replaceAll('_', ' ').replace(/([a-z])([A-Z])/gu, '$1 $2')
  .replace(/\bId\b/gu, 'ID').replace(/^./u, character => character.toUpperCase());
function auditValue(value: AuditValue | undefined): string {
  if (value === undefined) return 'not recorded';
  if (value === null) return 'empty';
  if (typeof value === 'string') return value || 'empty';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function HistoryEvent({ event, staff }: { readonly event: AuditEvent; readonly staff: ReadonlyMap<string, StaffMember> }) {
  const revisions = event.details && typeof event.details['fromRevision'] === 'number' && typeof event.details['toRevision'] === 'number'
    ? `Revision ${String(event.details['fromRevision'])} → ${String(event.details['toRevision'])}` : undefined;
  const actor = staff.get(event.actor);
  return <li><div><strong>{auditAction(event.action)}</strong><time dateTime={event.at}>{new Date(event.at).toLocaleString('en-IE')}</time></div>
    <small>Recorded by {actor?.name ?? event.actor}</small>
    {event.changes.length > 0 ? <dl>{event.changes.map(item => <div key={item.field}><dt>{auditAction(item.field)}</dt><dd>{item.redacted ? 'Changed — value hidden for privacy' : <>{auditValue(item.before)} <span aria-hidden="true">→</span> {auditValue(item.after)}</>}</dd></div>)}</dl> : revisions ? <p>{revisions}</p> : null}
  </li>;
}

function RelationshipForm({ initial, targetKind, onSave, onCancel }: { readonly initial?: RelationshipRecord; readonly targetKind: string; readonly onSave: (data: RelationshipData) => Promise<void>; readonly onCancel: () => void }) {
  const seed: RelationshipData = initial?.data ?? { fromPartyId: '', targetKind, targetId: '', role: '', effectiveFrom: null, effectiveTo: null, capacity: null, authorityEvidenceDocumentIds: [], ownershipShareBasisPoints: null };
  const [data, setData] = useState(seed); const [ownership, setOwnership] = useState(data.ownershipShareBasisPoints === null ? '' : String(data.ownershipShareBasisPoints / 100));
  const [busy, setBusy] = useState(false); const [failure, setFailure] = useState<string>();
  const roles: readonly string[] = targetKind === 'property' ? propertyRoles : targetKind === 'party' ? partyRoles : allRoles;
  const save = async () => {
    if (data.effectiveFrom && data.effectiveTo && data.effectiveTo < data.effectiveFrom) { setFailure('Effective end cannot be before the start date.'); return; }
    const percentage = ownership === '' ? null : Number(ownership);
    if (data.role !== 'owner' && percentage !== null) { setFailure('Only an owner relationship can have an ownership share.'); return; }
    setBusy(true); setFailure(undefined);
    try { await onSave({ ...data, ownershipShareBasisPoints: percentage === null ? null : Math.round(percentage * 100) }); }
    catch (error) { setFailure(errorMessage(error)); setBusy(false); }
  };
  return <form className="people-relationship-form" onSubmit={event => { event.preventDefault(); save().catch(() => undefined); }}>
    <div className="people-grid"><label>Role<select required value={data.role} onChange={event => { setData({ ...data, role: event.currentTarget.value }); }}><option value="">Choose a role</option>{roles.map(role => <option value={role} key={role}>{roleNames[role]}</option>)}{data.role && !roles.includes(data.role) && <option value={data.role}>{roleNames[data.role] ?? data.role}</option>}</select></label>
      <label>Effective from<input type="date" value={data.effectiveFrom ?? ''} onChange={event => { setData({ ...data, effectiveFrom: nullable(event.currentTarget.value) }); }} /></label>
      <label>Effective to<input type="date" value={data.effectiveTo ?? ''} onChange={event => { setData({ ...data, effectiveTo: nullable(event.currentTarget.value) }); }} /></label>
      <label>Ownership share (%)<input type="number" min="0" max="100" step="0.01" value={ownership} onChange={event => { setOwnership(event.currentTarget.value); }} /></label>
      <label>Capacity or context<input value={data.capacity ?? ''} onChange={event => { setData({ ...data, capacity: nullable(event.currentTarget.value) }); }} /></label>
      <label>Authority evidence document IDs<input value={data.authorityEvidenceDocumentIds.join(', ')} onChange={event => { setData({ ...data, authorityEvidenceDocumentIds: event.currentTarget.value.split(',').map(value => value.trim()).filter(Boolean) }); }} /></label></div>
    {failure && <p role="alert" className="people-error">{failure}</p>}
    <div className="people-actions"><button type="submit" disabled={busy}>{initial ? 'Save relationship' : 'Add relationship'}</button><button type="button" className="people-secondary" disabled={busy} onClick={onCancel}>Cancel</button></div>
  </form>;
}

export function RelationshipsPanel({ client, record, organisationId, onNavigate, onChanged, canEditRestricted }: { readonly client: PeopleClient; readonly record: PartyRecord; readonly organisationId: string; readonly onNavigate: (hash: string) => void; readonly onChanged: () => Promise<void>; readonly canEditRestricted: boolean }) {
  const [items, setItems] = useState<readonly RelationshipItem[]>([]); const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(true); const [failure, setFailure] = useState<string>(); const [readFailure, setReadFailure] = useState<ReadFailure>(); const [editing, setEditing] = useState<RelationshipItem>();
  const [adding, setAdding] = useState(false); const [targetKind, setTargetKind] = useState<'party' | 'property'>('property'); const [query, setQuery] = useState(''); const [candidates, setCandidates] = useState<readonly (PartyRecord | LinkedRecord)[]>([]); const [selected, setSelected] = useState<PartyRecord | LinkedRecord>();
  const [searching, setSearching] = useState(false); const pending = useRef<{ readonly signature: string; readonly key: string } | undefined>(undefined);
  const searchGeneration = useRef(0); const searchAbort = useRef<AbortController | undefined>(undefined);
  const invalidateSearch = () => {
    searchGeneration.current += 1; searchAbort.current?.abort(); searchAbort.current = undefined;
    setSearching(false); setCandidates([]); setSelected(undefined);
  };
  const load = async (after?: string) => {
    setLoading(true); setReadFailure(undefined);
    try { const page = await client.listRelationships(record.kind, record.id, after); setItems(current => after ? [...current, ...page.records] : page.records); setCursor(page.nextCursor); }
    catch (error) { setReadFailure({ message: errorMessage(error), ...(after === undefined ? {} : { after }) }); } finally { setLoading(false); }
  };
  useEffect(() => {
    let active = true;
    client.listRelationships(record.kind, record.id).then(page => { if (active) { setItems(page.records); setCursor(page.nextCursor); setReadFailure(undefined); setLoading(false); } })
      .catch((error: unknown) => { if (active) { setReadFailure({ message: errorMessage(error) }); setLoading(false); } });
    return () => { active = false; };
  }, [client, record.id, record.kind]);
  useEffect(() => () => { searchGeneration.current += 1; searchAbort.current?.abort(); }, [client, record.id]);
  const counterpart = (item: RelationshipItem): LinkedRecord => item.relationship.data.fromPartyId === record.id ? item.target : item.party;
  const saveExisting = async (item: RelationshipItem, data: RelationshipData) => {
    pending.current = idempotencyFor(pending.current, data);
    await client.saveRelationship({ id: item.relationship.id, expectedRevision: item.relationship.revision, data }, pending.current.key);
    pending.current = undefined; setEditing(undefined); await load(); await onChanged();
  };
  const end = async (item: RelationshipItem) => {
    const data = { ...item.relationship.data, effectiveTo: localDateToday() }; pending.current = idempotencyFor(pending.current, data);
    try { await client.saveRelationship({ id: item.relationship.id, expectedRevision: item.relationship.revision, data }, pending.current.key); pending.current = undefined; await load(); await onChanged(); }
    catch (error) { setFailure(errorMessage(error)); }
  };
  const search = async () => {
    const term = query.trim(); if (!term) { invalidateSearch(); return; }
    const kind = targetKind; const generation = ++searchGeneration.current; searchAbort.current?.abort();
    const controller = new AbortController(); searchAbort.current = controller; setSearching(true); setCandidates([]); setSelected(undefined); setFailure(undefined);
    try {
      const results = kind === 'party' ? await client.searchParties(term, 20, controller.signal) : await client.searchProperties(term, controller.signal);
      if (generation === searchGeneration.current) setCandidates(results);
    } catch (error) { if (generation === searchGeneration.current && !controller.signal.aborted) setFailure(errorMessage(error)); }
    finally { if (generation === searchGeneration.current) { searchAbort.current = undefined; setSearching(false); } }
  };
  const create = async (changes: RelationshipData) => {
    const selectedMatchesKind = selected && (targetKind === 'property'
      ? selected.kind === 'property'
      : selected.kind === 'person' || selected.kind === 'organisation' || selected.kind === 'party_group');
    if (!selected || !selectedMatchesKind) {
      setFailure('That search result is no longer valid. Search again before adding the relationship.'); return;
    }
    const data: RelationshipData = { ...changes, fromPartyId: record.id, targetKind, targetId: selected.id };
    pending.current = idempotencyFor(pending.current, data); await client.saveRelationship({ data }, pending.current.key);
    pending.current = undefined; setAdding(false); setSelected(undefined); setCandidates([]); await load(); await onChanged();
  };
  return <section className="people-section"><header><div><h2>Relationships</h2><p>Properties and parties connected with this record.</p></div>{!record.archivedAt && <button type="button" className="people-secondary" onClick={() => { setAdding(true); }}>Add relationship</button>}</header>
    {failure && <p role="alert" className="people-error">{failure}</p>}
    {readFailure ? <><p role="alert" className="people-error">{readFailure.message}</p><button type="button" className="people-secondary" disabled={loading} onClick={() => { load(readFailure.after).catch(() => undefined); }}>Try again</button></> : null}
    {adding && <div className="people-linker"><div className="people-grid"><label>Link to<select value={targetKind} onChange={event => { invalidateSearch(); setTargetKind(event.currentTarget.value as 'party' | 'property'); }}><option value="property">Property</option><option value="party">Person, organisation or group</option></select></label><label>Search<input type="search" value={query} onChange={event => { invalidateSearch(); setQuery(event.currentTarget.value); }} /></label></div><div className="people-actions"><button type="button" className="people-secondary" disabled={searching || !query.trim()} onClick={() => { search().catch(() => undefined); }}>{searching ? 'Searching…' : 'Search'}</button><button type="button" className="people-text-button" onClick={() => { invalidateSearch(); setAdding(false); }}>Cancel</button></div>
      {!selected && candidates.length > 0 && <ul className="people-candidates">{candidates.filter(item => item.id !== record.id).map(item => <li key={item.id}><button type="button" onClick={() => { setSelected(item); }}>{candidateName(item)}</button></li>)}</ul>}
      {selected && <><p>Linking <strong>{candidateName(selected)}</strong></p><RelationshipForm targetKind={targetKind} onSave={create} onCancel={() => { setSelected(undefined); }} /></>}
    </div>}
    {loading && items.length === 0 ? <p role="status">Loading relationships…</p> : !readFailure && items.length === 0 ? <p>No relationships are recorded yet.</p> : items.length > 0 ? <ul className="people-relationship-list">{items.map(item => { const other = counterpart(item); const href = linkedRecordHash(organisationId, other); const restricted = item.relationship.data.targetKind !== 'party' && item.relationship.data.targetKind !== 'property'; const editable = !record.archivedAt && (!restricted || canEditRestricted); return <li key={item.relationship.id}>{editing?.relationship.id === item.relationship.id ? <RelationshipForm initial={item.relationship} targetKind={item.relationship.data.targetKind} onSave={data => saveExisting(item, data)} onCancel={() => { setEditing(undefined); }} /> : <><div>{href === undefined ? <span className="people-record-label">{other.name || 'Untitled record'}</span> : <a href={href} className="people-record-link" onClick={event => { event.preventDefault(); onNavigate(href); }}>{other.name || 'Untitled record'}</a>}<small>{[roleNames[item.relationship.data.role] ?? item.relationship.data.role, item.relationship.data.capacity, item.relationship.data.effectiveFrom || item.relationship.data.effectiveTo ? `${item.relationship.data.effectiveFrom ?? 'Beginning'} – ${item.relationship.data.effectiveTo ?? 'current'}` : null, item.relationship.data.ownershipShareBasisPoints === null ? null : `${String(item.relationship.data.ownershipShareBasisPoints / 100)}% ownership`].filter(Boolean).join(' · ')}</small></div>{editable && <div className="people-row-actions"><GhostIconButton type="button" className="people-text-button" icon="edit" label={`Edit relationship with ${other.name || 'untitled record'}`} onClick={() => { setEditing(item); }} />{!item.relationship.data.effectiveTo && <button type="button" className="people-text-button" onClick={() => { end(item).catch(() => undefined); }}>End</button>}</div>}</>}</li>; })}</ul> : null}
    {cursor && !readFailure && <button type="button" className="people-secondary" disabled={loading} onClick={() => { load(cursor).catch(() => undefined); }}>Load more relationships</button>}
  </section>;
}

export function ActivityPanel({ client, record }: { readonly client: PeopleClient; readonly record: PartyRecord }) {
  const [activities, setActivities] = useState<readonly ActivityItem[]>([]); const [cursor, setCursor] = useState<string>(); const [note, setNote] = useState('');
  const [busy, setBusy] = useState(!record.archivedAt); const [failure, setFailure] = useState<string>(); const [readFailure, setReadFailure] = useState<ReadFailure>(); const [staff, setStaff] = useState<ReadonlyMap<string, StaffMember>>(() => new Map()); const pending = useRef<{ readonly signature: string; readonly key: string } | undefined>(undefined);
  const load = async (after?: string) => { setBusy(true); setReadFailure(undefined); try { const page = await client.listActivity(record, after); setActivities(current => after ? [...current, ...page.activities] : page.activities); setCursor(page.next); } catch (error) { setReadFailure({ message: errorMessage(error), ...(after === undefined ? {} : { after }) }); } finally { setBusy(false); } };
  useEffect(() => {
    if (record.archivedAt) return;
    let active = true;
    client.listActivity(record).then(page => { if (active) { setActivities(page.activities); setCursor(page.next); setReadFailure(undefined); setBusy(false); } })
      .catch((error: unknown) => { if (active) { setReadFailure({ message: errorMessage(error) }); setBusy(false); } });
    return () => { active = false; };
  }, [client, record]);
  useEffect(() => {
    const controller = new AbortController();
    client.staff(controller.signal).then(members => { if (!controller.signal.aborted) setStaff(new Map(members.map(member => [member.id, member]))); }).catch(() => undefined);
    return () => { controller.abort(); };
  }, [client]);
  const save = async () => { const text = note.trim(); if (!text) return; setBusy(true); setFailure(undefined); pending.current = idempotencyFor(pending.current, { text, revision: record.revision }); try { await client.addNote(record, text, pending.current.key); pending.current = undefined; setNote(''); await load(); } catch (error) { setFailure(errorMessage(error)); setBusy(false); } };
  return <section className="people-section people-activity"><h2>Touchpoints</h2><p>Notes and activity shared with your agency.</p>
    {record.archivedAt ? <p>Shared activity is unavailable for an archived People record.</p> : <><form onSubmit={event => { event.preventDefault(); save().catch(() => undefined); }}><label>Add a note to the shared record<textarea rows={3} maxLength={2000} required value={note} onChange={event => { setNote(event.currentTarget.value); }} /></label><button type="submit" disabled={busy}>Save to shared record</button></form>{failure && <p role="alert" className="people-error">{failure}</p>}{readFailure ? <><p role="alert" className="people-error">{readFailure.message}</p><button type="button" className="people-secondary" disabled={busy} onClick={() => { load(readFailure.after).catch(() => undefined); }}>Try again</button></> : null}{activities.length === 0 && busy ? <p role="status">Loading shared activity…</p> : !readFailure && activities.length === 0 ? <p className="people-activity-empty">No shared notes or activity yet.</p> : activities.length > 0 ? <ol className="people-touchpoints">{activities.map(item => <li key={item.id}><details><summary><span className="people-touchpoint-heading"><strong>{activityNames[item.type] ?? 'Activity'}</strong><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString('en-IE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</time></span><span className="people-touchpoint-preview">{item.summary}</span><span className="people-touchpoint-chevron" aria-hidden="true" /></summary><div className="people-touchpoint-detail">{item.createdBy ? <small>Recorded by {staff.get(item.createdBy)?.name ?? item.createdBy}</small> : <small>No author recorded</small>}</div></details></li>)}</ol> : null}{cursor && !readFailure && <button type="button" className="people-secondary" disabled={busy} onClick={() => { load(cursor).catch(() => undefined); }}>Load earlier activity</button>}</>}
  </section>;
}

export function HistoryPanel({ client, record }: { readonly client: PeopleClient; readonly record: PartyRecord }) {
  const [events, setEvents] = useState<readonly AuditEvent[]>([]);
  const [next, setNext] = useState<AuditCursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [staff, setStaff] = useState<ReadonlyMap<string, StaffMember>>(() => new Map());
  const pending = useRef<AbortController | undefined>(undefined);
  const load = async (before?: AuditCursor) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true); setFailure(undefined);
    try {
      const result = await client.history(record, before, controller.signal);
      if (pending.current !== controller) return;
      setEvents(current => before ? [...current, ...result.items] : result.items);
      setNext(result.next);
    } catch (error) { if (!controller.signal.aborted) setFailure(errorMessage(error)); }
    finally { if (pending.current === controller) { pending.current = undefined; setLoading(false); } }
  };
  useEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    client.history(record, undefined, controller.signal).then(result => {
      if (pending.current === controller) { setEvents(result.items); setNext(result.next); setLoading(false); }
    }).catch((error: unknown) => {
      if (pending.current === controller && !controller.signal.aborted) { setFailure(errorMessage(error)); setLoading(false); }
    });
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [client, record]);
  useEffect(() => {
    const controller = new AbortController();
    client.staff(controller.signal).then(members => {
      if (!controller.signal.aborted) setStaff(new Map(members.map(member => [member.id, member])));
    }).catch(() => undefined);
    return () => { controller.abort(); };
  }, [client]);
  return <section className="people-section"><h2>Record history</h2><p>Changes to this shared CRM record, including who made them and when.</p>
    {failure ? <><p role="alert" className="people-error">{failure}</p><button type="button" className="people-secondary" disabled={loading} onClick={() => { load(next ?? undefined).catch(() => undefined); }}>Try again</button></> : null}
    {events.length > 0 ? <ol className="people-timeline people-history">{events.map(event => <HistoryEvent key={`${event.source}:${event.id}`} event={event} staff={staff} />)}</ol>
      : loading ? <p role="status">Loading record history…</p> : !failure ? <p>No history has been recorded for this record.</p> : null}
    {next && !failure ? <button type="button" className="people-secondary" disabled={loading} onClick={() => { load(next).catch(() => undefined); }}>Load earlier history</button> : null}
  </section>;
}

export function MergePanel({ client, survivor, onMerged }: { readonly client: PeopleClient; readonly survivor: PartyRecord; readonly onMerged: (record: PartyRecord) => Promise<void> }) {
  const [query, setQuery] = useState(''); const [results, setResults] = useState<readonly PartyRecord[]>([]); const [duplicate, setDuplicate] = useState<PartyRecord>(); const [proposal, setProposal] = useState<MergeProposal>(); const [approved, setApproved] = useState(false); const [busy, setBusy] = useState(false); const [failure, setFailure] = useState<string>();
  const proposeKey = useRef<string | undefined>(undefined); const confirmKey = useRef<string | undefined>(undefined);
  const search = async () => { const term = query.trim(); if (!term) return; setBusy(true); setFailure(undefined); try { setResults((await client.searchPeople(term, 20)).filter(item => item.id !== survivor.id && !item.archivedAt)); } catch (error) { setFailure(errorMessage(error)); } finally { setBusy(false); } };
  const propose = async (record: PartyRecord) => { setDuplicate(record); setBusy(true); setFailure(undefined); proposeKey.current = crypto.randomUUID(); try { setProposal(await client.proposeMerge(survivor, record, proposeKey.current)); } catch (error) { setFailure(errorMessage(error)); } finally { setBusy(false); } };
  const confirm = async () => { if (!proposal || !approved) return; setBusy(true); setFailure(undefined); confirmKey.current ??= crypto.randomUUID(); try { const result = await client.confirmMerge(proposal.proposalId, confirmKey.current); await onMerged(result.survivor); setProposal(undefined); setDuplicate(undefined); setApproved(false); setResults([]); setQuery(''); confirmKey.current = undefined; } catch (error) { setFailure(errorMessage(error)); } finally { setBusy(false); } };
  return <section className="people-section"><h2>Merge a duplicate person</h2><div><p>Keep {peopleRecordName(survivor)} and find the duplicate record to archive. Names alone are not evidence of a duplicate.</p>
    {!proposal && <><div className="people-search-row"><label>Search for the duplicate person<input type="search" maxLength={320} value={query} onChange={event => { setQuery(event.currentTarget.value); }} /></label><button type="button" className="people-secondary" disabled={busy} onClick={() => { search().catch(() => undefined); }}>Search</button></div><ul className="people-candidates">{results.map(record => <li key={record.id}><button type="button" onClick={() => { propose(record).catch(() => undefined); }}><strong>{peopleRecordName(record)}</strong></button></li>)}</ul></>}
    {proposal && duplicate && <div className="people-merge-review"><h3>Review the merge</h3><p>{proposal.preview.survivor.displayName} will remain. {proposal.preview.merged.displayName} will be archived.</p><dl><div><dt>Resulting name</dt><dd>{proposal.preview.result?.displayName}</dd></div><div><dt>Linked items moved</dt><dd>{proposal.preview.affectedCount}</dd></div></dl><p>Contact details and communication records are combined. Linked records and documents move to the survivor. This cannot be undone here.</p>{proposal.expiresAt && <p>Preview expires {new Date(proposal.expiresAt).toLocaleString('en-IE')}.</p>}<label className="people-check"><input type="checkbox" checked={approved} onChange={event => { setApproved(event.currentTarget.checked); }} /><span>I have checked both records and approve archiving {proposal.preview.merged.displayName}.</span></label><div className="people-actions"><button type="button" className="people-danger" disabled={!approved || busy} onClick={() => { confirm().catch(() => undefined); }}>Merge people</button><button type="button" className="people-secondary" disabled={busy} onClick={() => { setProposal(undefined); setDuplicate(undefined); setApproved(false); }}>Cancel</button></div></div>}
    {failure && <p role="alert" className="people-error">{failure}</p>}
  </div></section>;
}

const privacyNames: Readonly<Record<string, string>> = { export: 'Export personal data', anonymise: 'Anonymise record', delete: 'Delete record' };
function download(file: { readonly filename: string; readonly contentType: string; readonly contentBase64: string }) {
  const bytes = Uint8Array.from(atob(file.contentBase64), character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.contentType }));
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = file.filename; document.body.append(anchor); anchor.click(); anchor.remove();
  setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
}

export interface PrivacyOutcome {
  readonly operation: string;
  readonly receipt: PrivacyReceipt;
}

export function PrivacyOutcomePanel({ client, outcome, onUpdated }: {
  readonly client: PeopleClient;
  readonly outcome: PrivacyOutcome;
  readonly onUpdated: (outcome: PrivacyOutcome) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const refresh = async () => {
    setBusy(true); setFailure(undefined);
    try { onUpdated({ ...outcome, receipt: await client.privacyStatus(outcome.receipt.operationId) }); }
    catch (error) { setFailure(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <section className="people-section people-review" aria-live="polite">
    <h2>{privacyNames[outcome.operation] ?? 'Privacy operation'}</h2>
    <p>Privacy operation {outcome.receipt.status.replaceAll('_', ' ')}.</p>
    {outcome.receipt.restrictions.map((item, index) => <p key={String(index)}>{item.reason}</p>)}
    {outcome.receipt.result?.exportDocuments?.map(file => isPreviewableDocument('', file.filename)
      ? <span className="people-actions" key={file.id}><button type="button" className="people-secondary" onClick={() => { openDocumentPreview({ source: { owner: 'crm', documentId: file.id }, filename: file.filename }); }}>Preview {file.filename}</button><button type="button" className="people-secondary" onClick={() => { client.documentContent(file.id).then(download).catch((error: unknown) => { setFailure(errorMessage(error)); }); }}>Download</button></span>
      : <button type="button" className="people-secondary" key={file.id} onClick={() => { client.documentContent(file.id).then(download).catch((error: unknown) => { setFailure(errorMessage(error)); }); }}>Download {file.filename}</button>)}
    {outcome.receipt.status.startsWith('pending_') ? <GhostIconButton type="button" icon="refresh" label="Check privacy operation status" disabled={busy} onClick={() => { refresh().catch(() => undefined); }} /> : null}
    {failure ? <p role="alert" className="people-error">{failure}</p> : null}
  </section>;
}

export function PrivacyPanel({ client, record, onReceipt }: {
  readonly client: PeopleClient;
  readonly record: PartyRecord;
  readonly onReceipt: (outcome: PrivacyOutcome) => void;
}) {
  const [operation, setOperation] = useState('export'); const [reason, setReason] = useState('');
  const [review, setReview] = useState<{ readonly proposalId: string; readonly input: { readonly operation: string; readonly subjectKind: PartyRecord['kind']; readonly subjectId: string; readonly reason: string } }>();
  const [busy, setBusy] = useState(false); const [confirming, setConfirming] = useState(false); const [failure, setFailure] = useState<string>();
  const proposePending = useRef<{ readonly signature: string; readonly key: string } | undefined>(undefined); const confirmKey = useRef<string | undefined>(undefined); const generation = useRef(0);
  const clearReview = () => { generation.current += 1; setReview(undefined); confirmKey.current = undefined; };
  const propose = async () => {
    const input = { operation, subjectKind: record.kind, subjectId: record.id, reason: reason.trim() }; if (!input.reason) return;
    const requestGeneration = ++generation.current; setBusy(true); setFailure(undefined); proposePending.current = idempotencyFor(proposePending.current, input);
    try {
      const result = await client.proposePrivacy(input, proposePending.current.key);
      if (requestGeneration !== generation.current) return;
      setReview({ proposalId: result.proposalId, input }); proposePending.current = undefined; confirmKey.current = undefined;
    } catch (error) { if (requestGeneration === generation.current) setFailure(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const confirm = async () => {
    if (!review) return; setBusy(true); setConfirming(true); confirmKey.current ??= crypto.randomUUID();
    try {
      const receipt = await client.confirmPrivacy(review.proposalId, confirmKey.current);
      onReceipt({ operation: review.input.operation, receipt });
      setReview(undefined); confirmKey.current = undefined;
    }
    catch (error) { setFailure(errorMessage(error)); }
    finally { setBusy(false); setConfirming(false); }
  };
  return <section className="people-section"><h2>Privacy operations</h2><form onSubmit={event => { event.preventDefault(); propose().catch(() => undefined); }}><div className="people-grid"><label>Operation<select disabled={confirming} value={operation} onChange={event => { setOperation(event.currentTarget.value); clearReview(); }}><option value="export">Export personal data</option><option value="anonymise">Anonymise record</option><option value="delete">Delete record</option></select></label><label>Reason for the audit record<input disabled={confirming} required maxLength={500} value={reason} onChange={event => { setReason(event.currentTarget.value); clearReview(); }} /></label></div><button type="submit" className="people-secondary" disabled={busy}>Review privacy operation</button></form>
    {review ? <div className="people-review"><h3>{privacyNames[review.input.operation]}</h3><p>{review.input.reason}</p><div className="people-actions"><button type="button" className="people-danger" disabled={busy} onClick={() => { confirm().catch(() => undefined); }}>Confirm {privacyNames[review.input.operation]?.toLowerCase()}</button><button type="button" className="people-secondary" disabled={confirming} onClick={clearReview}>Cancel</button></div></div> : null}
    {failure && <p role="alert" className="people-error">{failure}</p>}
  </section>;
}
