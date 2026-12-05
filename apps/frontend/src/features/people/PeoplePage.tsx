import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { createPeopleClient, peopleRecordName, type ActivityItem, type GroupData, type OrganisationData, type PartyData, type PartyDetail, type PartyKind, type PartyRecord, type PersonData, type PostalAddress, type RelationshipItem } from '../../adapters/people-client.js';
import { OfficeRequestError } from '../../adapters/office-client.js';
import { ConfirmDialog, Dialog } from '../../shared/Dialog.js';
import { GhostIconButton, GhostIconLink } from '../../shared/GhostIconButton.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { PartyEditor } from './editors.js';
import { ActivityPanel, HistoryPanel, MergePanel, PrivacyOutcomePanel, PrivacyPanel, RelationshipsPanel, relationshipRoleNames, type PrivacyOutcome } from './panels.js';
import { canManagePeople, directory, errorMessage, idempotencyFor, linkedRecordHash, localDateToday, parsePeopleRoute, peopleDirectoryHash, peopleRecordHash } from './model.js';
import { PeopleTabs } from './PeopleTabs.js';
import { PortalEmailReview } from './PortalEmailReview.js';
import { StaffDirectory } from './StaffDirectory.js';
import './people.css';

const entityNames: Readonly<Record<string, string>> = { company: 'Company', partnership: 'Partnership', trust: 'Trust', public_body: 'Public body', charity: 'Charity', other: 'Other' };
const purposeNames: Readonly<Record<string, string>> = { purchasers: 'Purchasers', owners: 'Owners', applicants: 'Applicants', tenants: 'Tenants', other: 'Other' };
const channelNames: Readonly<Record<string, string>> = { email: 'Email', telephone: 'Telephone', post: 'Post' };
const roleNames: Readonly<Record<string, string>> = { buyer: 'Buyer', landlord: 'Landlord', renter: 'Renter', seller: 'Seller' };
const humanise = (value: string): string => value.replaceAll('_', ' ').replace(/^./u, character => character.toUpperCase());
const typeName = (kind: PartyKind): string => directory[kind].singular;
const directoryScopeKey = (userId: string, organisationId: string): string => JSON.stringify([userId, organisationId, 'directory']);
const recordScopeKey = (userId: string, organisationId: string, recordId: string): string => JSON.stringify([userId, organisationId, 'record', recordId]);
const detailAccessLost = (error: unknown): boolean => error instanceof OfficeRequestError && ([401, 403].includes(error.status) || error.code === 'organisation_changed');
const dataSavingEnabled = (): boolean => (navigator as Navigator & { readonly connection?: { readonly saveData?: boolean } }).connection?.saveData === true;

interface PeoplePageProps extends FeatureProps {
  readonly renderPurchasingMandates?: (record: PartyRecord, administrator: boolean) => ReactNode;
}

function committedRecordProblem(record: PartyRecord, expected: { readonly id?: string; readonly kind: PartyKind; readonly minimumRevision?: number }): string | undefined {
  if (!record.id || record.kind !== expected.kind || expected.id !== undefined && record.id !== expected.id
    || !Number.isInteger(record.revision) || record.revision <= 0
    || expected.minimumRevision !== undefined && record.revision < expected.minimumRevision) {
    return 'The CRM returned a different or older People record after saving.';
  }
  return undefined;
}
function preferred(values: readonly { readonly value: string; readonly preferred: boolean }[]): string | undefined {
  return values.find(value => value.preferred)?.value ?? values[0]?.value;
}

const emailHref = (value: string): string | undefined => /^[^\s@]+@[^\s@]+$/u.test(value.trim()) ? `mailto:${encodeURIComponent(value.trim()).replace('%40', '@')}` : undefined;
const telephoneHref = (value: string): string | undefined => {
  const number = value.trim().replace(/(?!^)\+/gu, '').replace(/[^\d+]/gu, '');
  return number.replace(/\D/gu, '').length >= 3 ? `tel:${number}` : undefined;
};
function preferredContactHref(values: readonly { readonly value: string; readonly preferred: boolean }[], href: (value: string) => string | undefined): string | undefined {
  return href(values.find(item => item.preferred && href(item.value) !== undefined)?.value ?? '')
    ?? values.map(item => href(item.value)).find((value): value is string => value !== undefined);
}

function addressText(address: PostalAddress): string {
  return [...address.lines, address.localityOrTownland, address.townOrCity, address.countyOrRegion, address.postalCode, address.countryCode].filter(Boolean).join(', ');
}

function Directory({ kind, setKind, client, organisationId, scopeIdentity, archivedOnly, setArchivedOnly, active, refreshToken, onOpen, onCreate, onAccessLost, onStaff }: {
  readonly kind: PartyKind; readonly setKind: (kind: PartyKind) => void; readonly client: ReturnType<typeof createPeopleClient>;
  readonly organisationId: string;
  readonly scopeIdentity: string;
  readonly archivedOnly: boolean; readonly setArchivedOnly: (value: boolean) => void; readonly active: boolean; readonly refreshToken: number;
  readonly onOpen: (record: PartyRecord) => void; readonly onCreate: () => void; readonly onAccessLost: () => void; readonly onStaff: () => void;
}) {
  const [query, setQuery] = useState(''); const [appliedQuery, setAppliedQuery] = useState('');
  const scope = `${scopeIdentity}\u0000${kind}\u0000${kind === 'person' && archivedOnly ? 'archived' : 'current'}\u0000${appliedQuery}\u0000${String(refreshToken)}`;
  const [page, setPage] = useState<{ readonly scope: string; readonly records: readonly PartyRecord[]; readonly cursor?: string; readonly loading: boolean; readonly failure?: string }>(() => ({ scope, records: [], loading: true }));
  const request = useRef<{ readonly id: number; readonly controller: AbortController; readonly scope: string; readonly after?: string } | undefined>(undefined); const requestId = useRef(0); const loadedRequest = useRef<string | undefined>(undefined);
  const requestScope = scope;
  const load = useCallback(async (after?: string) => {
    request.current?.controller.abort();
    const controller = new AbortController(); const id = requestId.current + 1; requestId.current = id; request.current = { id, controller, scope: requestScope, ...(after === undefined ? {} : { after }) };
    setPage(current => ({ scope, records: after && current.scope === scope ? current.records : [], ...(after && current.scope === scope && current.cursor ? { cursor: current.cursor } : {}), loading: true }));
    try {
      const result = await client.list(kind, { ...(appliedQuery ? { query: appliedQuery } : {}), ...(kind === 'person' && archivedOnly ? { archivedOnly: true } : {}), ...(after ? { after } : {}), limit: 24 }, controller.signal);
      if (controller.signal.aborted || requestId.current !== id) return;
      request.current = undefined;
      setPage(current => ({ scope, records: after && current.scope === scope ? [...current.records, ...result.records] : result.records, ...(result.nextCursor ? { cursor: result.nextCursor } : {}), loading: false }));
      loadedRequest.current = requestScope;
    } catch (error) {
      if (controller.signal.aborted || requestId.current !== id) return;
      request.current = undefined;
      const accessLost = detailAccessLost(error);
      setPage(current => ({ scope, records: !accessLost && current.scope === scope ? current.records : [], ...(!accessLost && current.scope === scope && current.cursor ? { cursor: current.cursor } : {}), loading: false, failure: errorMessage(error) }));
      if (accessLost) onAccessLost();
      loadedRequest.current = requestScope;
    }
  }, [appliedQuery, archivedOnly, client, kind, onAccessLost, requestScope, scope]);
  useEffect(() => {
    if (!active) {
      request.current?.controller.abort(); requestId.current += 1;
      return;
    }
    const interrupted = request.current;
    if (interrupted?.scope === requestScope && interrupted.controller.signal.aborted) {
      load(interrupted.after).catch(() => undefined);
      return () => { request.current?.controller.abort(); requestId.current += 1; };
    }
    if (loadedRequest.current === requestScope) return;
    load().catch(() => undefined);
    return () => { request.current?.controller.abort(); requestId.current += 1; };
  }, [active, load, requestScope]);
  const currentPage: typeof page = page.scope === scope ? page : { scope, records: [], loading: true };
  const { records, cursor, loading, failure } = currentPage;
  const metadata = (record: PartyRecord): string => {
    if (record.kind === 'party_group') { const data = record.data as GroupData; return `${purposeNames[data.purpose] ?? data.purpose} · ${String(data.memberPartyIds.length)} ${data.memberPartyIds.length === 1 ? 'member' : 'members'}`; }
    if (record.kind === 'organisation') { const data = record.data as OrganisationData; return [entityNames[data.entityType], preferred(data.emails), preferred(data.telephones), data.addresses[0]?.townOrCity].filter(Boolean).join(' · '); }
    const data = record.data as PersonData; return [preferred(data.emails), preferred(data.telephones), data.addresses[0]?.townOrCity].filter(Boolean).join(' · ');
  };
  return <>
    <PageHeader title={directory[kind].tab} mobileShellTitle={kind === 'person'} />
    <PeopleTabs current={kind} onSelect={value => { if (value === 'staff') onStaff(); else { setKind(value); if (value !== 'person') setArchivedOnly(false); } }} />
    <form className="people-directory-toolbar" role="search" onSubmit={event => { event.preventDefault(); setAppliedQuery(query.trim()); }}>
      <label className="visually-hidden" htmlFor="people-directory-query">Search {directory[kind].plural}</label>
      <div className="people-directory-search">
        <input id="people-directory-query" type="search" maxLength={320} autoComplete="off" placeholder={`Search ${directory[kind].plural}`} value={query} onChange={event => { setQuery(event.currentTarget.value); }} />
        <GhostIconButton type="submit" icon="search" label="Search" disabled={loading} />
      </div>
      <GhostIconButton icon="add" label={`Add ${directory[kind].singular}`} className="people-directory-action" onClick={onCreate} />
      {kind === 'person' ? <GhostIconButton icon="archive" label={archivedOnly ? 'Show current people' : 'Show archived people'} className="people-directory-action" aria-pressed={archivedOnly} disabled={loading} onClick={() => { setArchivedOnly(!archivedOnly); }} /> : null}
    </form>
    <p className="people-status" role="status">{loading && records.length === 0 ? `Loading ${directory[kind].plural}…` : failure && records.length === 0 ? '' : appliedQuery ? `${String(records.length)} ${records.length === 1 ? directory[kind].singular : directory[kind].plural} shown.` : ''}</p>
    {failure ? <><p role="alert" className="people-error">{failure}</p><button type="button" className="people-secondary" disabled={loading} onClick={() => { load(cursor).catch(() => undefined); }}>Try again</button></> : null}
    {!loading && !failure && records.length === 0 ? <p className="people-empty">{archivedOnly ? 'No archived people found.' : appliedQuery ? `No ${directory[kind].plural} match this search.` : `There are no ${directory[kind].plural} in this agency yet.`}</p> : <ul className="people-directory-list">{records.map(record => <li key={record.id}><a href={peopleRecordHash(organisationId, record.id)} onPointerEnter={() => { if (!dataSavingEnabled()) client.prefetchDetail(record.id); }} onFocus={() => { if (!dataSavingEnabled()) client.prefetchDetail(record.id); }} onClick={event => { event.preventDefault(); onOpen(record); }}><span><strong>{peopleRecordName(record)}</strong>{metadata(record) && <small>{metadata(record)}</small>}</span><span aria-hidden="true">→</span></a></li>)}</ul>}
    {cursor && <button type="button" className="people-secondary" disabled={loading} onClick={() => { load(cursor).catch(() => undefined); }}>Load more</button>}
  </>;
}

function Summary({ detail, organisationId }: { readonly detail: PartyDetail; readonly organisationId: string }) {
  const record = detail.record; const data = record.data;
  const contactValues = (values: readonly { readonly value: string; readonly preferred: boolean }[], href: (value: string) => string | undefined): ReactNode => <span className="people-contact-values">{values.map((item, index) => {
    const target = href(item.value);
    return <span key={`${item.value}:${String(index)}`}>{target ? <a href={target}>{item.value}</a> : item.value}{item.preferred ? ' (preferred)' : ''}</span>;
  })}</span>;
  const heading = peopleRecordName(record);
  const facts: readonly [string, ReactNode][] = record.kind === 'person' ? (() => { const person = data as PersonData; const fullName = [person.givenName, person.familyName].filter(Boolean).join(' '); return [['Full name', fullName && fullName !== heading ? fullName : null], ['Email', person.emails.length > 0 ? contactValues(person.emails, emailHref) : null], ['Telephone', person.telephones.length > 0 ? contactValues(person.telephones, telephoneHref) : null], ['Postal address', person.addresses.map(addressText).join('\n')], ['Preferred contact', person.preferredChannel && person.preferredChannel !== 'none' ? channelNames[person.preferredChannel] ?? person.preferredChannel.replaceAll('_', ' ') : null]]; })()
    : record.kind === 'organisation' ? (() => { const organisation = data as OrganisationData; return [['Legal name', organisation.legalName !== heading ? organisation.legalName : null], ['Trading name', organisation.tradingName && organisation.tradingName !== heading ? organisation.tradingName : null], ['Entity type', entityNames[organisation.entityType]], ['Registration', [organisation.registrationJurisdiction, organisation.registrationNumber].filter(Boolean).join(' · ')], ['Email', organisation.emails.length > 0 ? contactValues(organisation.emails, emailHref) : null], ['Telephone', organisation.telephones.length > 0 ? contactValues(organisation.telephones, telephoneHref) : null], ['Postal address', organisation.addresses.map(addressText).join('\n')]]; })()
      : [['Purpose', purposeNames[(data as GroupData).purpose]]];
  const visibleFacts = facts.filter(([, value]) => value !== null && value !== undefined && value !== '');
  return <section className="people-summary"><h2 className="visually-hidden">{record.kind === 'person' ? 'Contact details' : record.kind === 'organisation' ? 'Organisation details' : 'Group details'}</h2>
    {visibleFacts.length > 0 ? <dl>{visibleFacts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl> : <p className="people-summary-empty">No details have been added yet.</p>}
    {detail.linkedParties.length > 0 && <><h3>{record.kind === 'organisation' ? 'Associated people' : 'Members'}</h3><ul className="people-linked">{detail.linkedParties.map(party => { const href = linkedRecordHash(organisationId, party); return <li key={party.id}>{href === undefined ? <span>{party.name}</span> : <a href={href}>{party.name}</a>}<small>{party.kind.replaceAll('_', ' ')}</small></li>; })}</ul></>}
  </section>;
}

function RecordUtilities({ record, organisationId }: { readonly record: PartyRecord; readonly organisationId: string }) {
  const source = record.kind === 'person' ? (record.data as PersonData).source : null;
  const recordHref = `/account${peopleRecordHash(organisationId, record.id)}`;
  const [copyStatus, setCopyStatus] = useState<string>();
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(new URL(recordHref, window.location.origin).href);
      setCopyStatus('Link copied.');
    } catch { setCopyStatus('Could not copy the link.'); }
  };
  return <details className="people-record-utilities"><summary>Record details</summary>
    {source ? <dl className="people-provenance"><div><dt>Source</dt><dd>{source}</dd></div></dl> : null}
    <div className="people-record-link-actions"><a className="people-direct-link" target="_blank" rel="noopener" href={recordHref}>Open in new tab ↗</a><button type="button" className="people-text-button" onClick={() => { copyLink().catch(() => undefined); }}>Copy link</button></div>
    <p className="people-copy-status" role="status">{copyStatus}</p>
  </details>;
}

function ContactRoles({ client, record, compact = false }: { readonly client: ReturnType<typeof createPeopleClient>; readonly record: PartyRecord; readonly compact?: boolean }) {
  const [badges, setBadges] = useState<readonly string[]>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    client.roleBadges(record.id, localDateToday(), controller.signal).then(value => { setBadges(value); setFailure(undefined); }).catch((error: unknown) => {
      if (!controller.signal.aborted) setFailure(errorMessage(error));
    });
    return () => { controller.abort(); };
  }, [attempt, client, record.id, record.revision]);
  if (failure) return <><p role="alert" className="people-error">{failure}</p><button type="button" className="people-secondary" onClick={() => { setBadges(undefined); setFailure(undefined); setAttempt(value => value + 1); }}>Try again</button></>;
  if (!badges) return <p role="status" className={compact ? 'visually-hidden' : 'people-status'}>Loading contact roles…</p>;
  return badges.length > 0
    ? <div className="people-badges" aria-label="Current roles">{badges.map(role => <span key={role}>{roleNames[role] ?? humanise(role)}</span>)}</div>
    : compact ? null : <p>No current property roles.</p>;
}

function RelationshipSummary({ client, record, organisationId, active, onOpen, onNavigate }: { readonly client: ReturnType<typeof createPeopleClient>; readonly record: PartyRecord; readonly organisationId: string; readonly active: boolean; readonly onOpen: () => void; readonly onNavigate: (hash: string) => void }) {
  const [attempt, setAttempt] = useState(0);
  const scope = `${record.kind}\u0000${record.id}\u0000${String(attempt)}`;
  const [result, setResult] = useState<{ readonly scope: string; readonly items?: readonly RelationshipItem[]; readonly failure?: string }>(() => ({ scope }));
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    client.listRelationships(record.kind, record.id, undefined, controller.signal).then(page => {
      if (!controller.signal.aborted) setResult({ scope, items: page.records });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ scope, failure: errorMessage(error) });
    });
    return () => { controller.abort(); };
  }, [active, client, record.id, record.kind, scope]);
  const current = result.scope === scope ? result : { scope };
  const { items, failure } = current;
  const counterpart = (item: RelationshipItem) => item.relationship.data.fromPartyId === record.id ? item.target : item.party;
  return <section className="people-relationship-summary"><h2>Connected records</h2>
    {failure ? <><p role="alert" className="people-error">{failure}</p><button type="button" className="people-secondary" onClick={() => { setAttempt(value => value + 1); }}>Try again</button></>
      : items === undefined ? <p role="status" className="people-status">Loading relationships…</p>
        : items.length === 0 ? <><p>No connected properties or people yet.</p><button type="button" className="people-text-button" onClick={onOpen}>Add a connection</button></>
          : <><ul>{items.slice(0, 3).map(item => { const other = counterpart(item); const href = linkedRecordHash(organisationId, other); const role = relationshipRoleNames[item.relationship.data.role] ?? humanise(item.relationship.data.role); return <li key={item.relationship.id}>{href ? <a href={href} onClick={event => { event.preventDefault(); onNavigate(href); }}>{other.name || 'Untitled record'}</a> : <span>{other.name || 'Untitled record'}</span>}<small>{role}</small></li>; })}</ul><button type="button" className="people-text-button" onClick={onOpen}>See all connections</button></>}
  </section>;
}

function RecentContext({ client, record, active, onOpen }: { readonly client: ReturnType<typeof createPeopleClient>; readonly record: PartyRecord; readonly active: boolean; readonly onOpen: () => void }) {
  const [result, setResult] = useState<{ readonly items?: readonly ActivityItem[]; readonly failure?: string }>({});
  useEffect(() => {
    if (!active || record.archivedAt) return;
    const controller = new AbortController();
    client.listActivity(record, undefined, controller.signal).then(page => {
      if (!controller.signal.aborted) setResult({ items: page.activities });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ failure: errorMessage(error) });
    });
    return () => { controller.abort(); };
  }, [active, client, record]);
  return <section className="people-recent-context"><h2>Recent context</h2>
    {record.archivedAt ? <p>This record is archived.</p>
      : result.failure ? <p className="people-muted">Recent activity is unavailable.</p>
        : result.items === undefined ? <p role="status" className="people-status">Loading recent context…</p>
          : result.items.length === 0 ? <><p>No notes or activity yet.</p><button type="button" className="people-text-button" onClick={onOpen}>Add a note</button></>
            : <><ol>{result.items.slice(0, 2).map(item => <li key={item.id}><p>{item.summary}</p><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleDateString('en-IE', { day: 'numeric', month: 'short', year: 'numeric' })}</time></li>)}</ol><button type="button" className="people-text-button" onClick={onOpen}>See all activity</button></>}
  </section>;
}

function RecordView({ props, client, detail, privacyOutcome, onBack, onEdit, onReload, onPrivacyReceipt, onPrivacyDone }: { readonly props: PeoplePageProps; readonly client: ReturnType<typeof createPeopleClient>; readonly detail: PartyDetail; readonly privacyOutcome?: PrivacyOutcome; readonly onBack: () => void; readonly onEdit: () => void; readonly onReload: (committed?: PartyRecord) => Promise<void>; readonly onPrivacyReceipt: (outcome: PrivacyOutcome) => void; readonly onPrivacyDone: () => void }) {
  type RecordSection = 'overview' | 'relationships' | 'activity' | 'history';
  type ManageView = 'merge' | 'privacy';
  const record = detail.record; const organisationId = props.profile.organisationId ?? ''; const [failure, setFailure] = useState<string>(); const [archiving, setArchiving] = useState(false); const [archiveOpen, setArchiveOpen] = useState(false); const [archiveBlockedOpen, setArchiveBlockedOpen] = useState(false); const [activeSection, setActiveSection] = useState<RecordSection>('overview'); const [visitedSections, setVisitedSections] = useState<ReadonlySet<RecordSection>>(() => new Set<RecordSection>(['overview'])); const [actionOpen, setActionOpen] = useState(false); const [actionMounted, setActionMounted] = useState(false); const [manageView, setManageView] = useState<ManageView>('merge'); const archiveKey = useRef<string | undefined>(undefined); const management = canManagePeople(props.profile); const sectionId = useId();
  const canArchive = record.kind === 'person' && !record.archivedAt && detail.archiveBlockedReason !== undefined;
  const canMerge = management && record.kind === 'person' && !record.archivedAt;
  const contactData = record.kind === 'party_group' ? undefined : record.data as PersonData | OrganisationData;
  const email = contactData ? preferredContactHref(contactData.emails, emailHref) : undefined;
  const telephone = contactData ? preferredContactHref(contactData.telephones, telephoneHref) : undefined;
  const openAction = (view: ManageView) => { setManageView(view); setActionMounted(true); setActionOpen(true); };
  const selectSection = (section: RecordSection) => {
    setActiveSection(section);
    setVisitedSections(current => current.has(section) ? current : new Set([...current, section]));
  };
  const navigateSections = (event: ReactKeyboardEvent<HTMLButtonElement>, section: RecordSection) => {
    const sections: readonly RecordSection[] = ['overview', 'relationships', 'activity', 'history'];
    const current = sections.indexOf(section);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? sections.length - 1 : event.key === 'ArrowRight' ? (current + 1) % sections.length : event.key === 'ArrowLeft' ? (current - 1 + sections.length) % sections.length : -1;
    if (next < 0) return;
    event.preventDefault();
    const target = sections[next];
    if (!target) return;
    selectSection(target);
    requestAnimationFrame(() => { document.getElementById(`${sectionId}-${target}-tab`)?.focus(); });
  };
  const archive = async () => {
    if (record.kind !== 'person' || detail.archiveBlockedReason !== null) return;
    setArchiving(true); setFailure(undefined); archiveKey.current ??= crypto.randomUUID();
    try { const saved = await client.archivePerson(record.id, record.revision, archiveKey.current); await onReload(saved); setArchiveOpen(false); } catch (error) { setFailure(errorMessage(error)); } finally { setArchiving(false); }
  };
  return <>
    <PageHeader className="people-record-header" title={peopleRecordName(record)} actions={<>
      {email ? <GhostIconLink icon="unread" label="Email" href={email} /> : null}
      {telephone ? <GhostIconLink icon="call" label="Call" href={telephone} /> : null}
      {props.onAddTodo ? <GhostIconButton icon="add" label="Add to To-Do" onClick={() => { props.onAddTodo?.({ title: `Follow up with ${peopleRecordName(record)}`, source: { type: 'person', id: record.id } }); }} /> : null}
      {!record.archivedAt ? <GhostIconButton icon="edit" label={`Edit ${typeName(record.kind)}`} onClick={onEdit} /> : null}
    </>}>
      <GhostIconButton icon="left" label={`All ${directory[record.kind].plural}`} className="people-back" onClick={onBack} />
      {record.kind === 'person' ? <ContactRoles client={client} record={record} compact /> : null}
    </PageHeader>
    {record.archivedAt && <p className="people-status">This {typeName(record.kind)} is archived.</p>}{failure && <p role="alert" className="people-error">{failure}</p>}
    <nav className="people-record-tabs" role="tablist" aria-label="People record sections">{([
      ['overview', 'Overview'], ['relationships', 'Relationships'], ['activity', 'Activity'], ['history', 'History'],
    ] as const).map(([value, label]) => <button id={`${sectionId}-${value}-tab`} type="button" role="tab" aria-selected={activeSection === value} aria-controls={`${sectionId}-${value}-panel`} tabIndex={activeSection === value ? 0 : -1} key={value} onClick={() => { selectSection(value); }} onKeyDown={event => { navigateSections(event, value); }}>{label}</button>)}</nav>
    <div className="people-record-content">
      <div id={`${sectionId}-overview-panel`} role="tabpanel" aria-labelledby={`${sectionId}-overview-tab`} hidden={activeSection !== 'overview'}>
        <div className="people-record-overview"><Summary detail={detail} organisationId={organisationId} />
          <div className="people-record-context">
            <div className="people-property-context">
              {activeSection === 'overview' ? <RelationshipSummary client={client} record={record} organisationId={organisationId} active onNavigate={props.onNavigate} onOpen={() => { selectSection('relationships'); }} /> : null}
            </div>
            {activeSection === 'overview' ? <RecentContext client={client} record={record} active onOpen={() => { selectSection('activity'); }} /> : null}
          </div>
          <RecordUtilities record={record} organisationId={organisationId} />
          {management && props.profile.crmScope === 'full' && record.kind === 'person' && !record.archivedAt
            ? <PortalEmailReview record={record} client={client} onSaved={onReload} /> : null}
          {props.profile.crmScope === 'full' && record.kind === 'person' ? props.renderPurchasingMandates?.(record, management) : null}
          {canArchive || canMerge || management ? <section className="people-record-administration" aria-labelledby={`${sectionId}-administration-heading`}>
            <h2 id={`${sectionId}-administration-heading`}>Record administration</h2>
            {canArchive ? <div className="people-administration-row"><div><strong>Archive person</strong><p>Remove this person from the active directory while retaining their CRM history.</p></div><button type="button" className="people-secondary" disabled={archiving} onClick={() => {
              setFailure(undefined);
              if (detail.archiveBlockedReason) setArchiveBlockedOpen(true);
              else setArchiveOpen(true);
            }} aria-label="Archive person">Archive</button></div> : null}
            {canMerge ? <div className="people-administration-row"><div><strong>Merge duplicate</strong><p>Review two records before moving links and archiving the duplicate.</p></div><button type="button" className="people-secondary" aria-label="Merge a duplicate person" onClick={() => { openAction('merge'); }}>Review merge</button></div> : null}
            {management ? <div className="people-administration-row"><div><strong>Privacy and personal data</strong><p>Review an export, anonymisation or deletion request with an audit reason.</p></div><button type="button" className="people-secondary" aria-label="Privacy and personal data" onClick={() => { openAction('privacy'); }}>Open privacy tools</button></div> : null}
          </section> : null}
        </div>
      </div>
      <div id={`${sectionId}-relationships-panel`} role="tabpanel" aria-labelledby={`${sectionId}-relationships-tab`} hidden={activeSection !== 'relationships'}>{visitedSections.has('relationships') ? <RelationshipsPanel client={client} record={record} organisationId={organisationId} onNavigate={props.onNavigate} onChanged={onReload} canEditRestricted={props.profile.crmScope === 'full'} /> : null}</div>
      <div id={`${sectionId}-activity-panel`} role="tabpanel" aria-labelledby={`${sectionId}-activity-tab`} hidden={activeSection !== 'activity'}>{visitedSections.has('activity') ? <ActivityPanel client={client} record={record} /> : null}</div>
      <div id={`${sectionId}-history-panel`} role="tabpanel" aria-labelledby={`${sectionId}-history-tab`} hidden={activeSection !== 'history'}>{visitedSections.has('history') && activeSection === 'history' ? <HistoryPanel key={`${organisationId}:${record.id}:${String(record.revision)}`} client={client} record={record} /> : null}</div>
    </div>
    <Dialog open={archiveBlockedOpen} title="Cannot archive person" onClose={() => { setArchiveBlockedOpen(false); }}>
      <div className="dialog-copy"><p>{detail.archiveBlockedReason}</p></div>
      <div className="people-actions"><button type="button" onClick={() => { setArchiveBlockedOpen(false); }}>OK</button></div>
    </Dialog>
    <ConfirmDialog open={archiveOpen} title={`Archive ${peopleRecordName(record)}?`} confirmLabel="Archive person" destructive busy={archiving} {...failure ? { error: failure } : {}} onClose={() => { setArchiveOpen(false); }} onConfirm={() => { archive().catch(() => undefined); }}>
      <p>{peopleRecordName(record)} will move to the archive. Their record history will remain in CRM.</p>
    </ConfirmDialog>
    {actionMounted ? <Dialog open={actionOpen} presentation="editor" title={manageView === 'merge' ? 'Merge a duplicate person' : 'Privacy and personal data'} onClose={() => { setActionOpen(false); }}>
      <div className="people-more-dialog">
        <div hidden={manageView !== 'merge'}><MergePanel key="merge" client={client} survivor={record} onMerged={async saved => { props.onNavigate(peopleRecordHash(organisationId, saved.id)); await onReload(saved); }} /></div>
        <div hidden={manageView !== 'privacy'}>{privacyOutcome ? <><PrivacyOutcomePanel client={client} outcome={privacyOutcome} onUpdated={onPrivacyReceipt} /><div className="people-actions"><button type="button" onClick={() => { setActionOpen(false); onPrivacyDone(); }}>Done</button></div></> : <PrivacyPanel key="privacy" client={client} record={record} onReceipt={onPrivacyReceipt} />}</div>
      </div>
    </Dialog> : null}
  </>;
}

export function PeoplePage(props: PeoplePageProps) {
  const client = useMemo(() => createPeopleClient(props.client), [props.client]); const route = parsePeopleRoute(props.hash);
  const [archivedOnly, setArchivedOnly] = useState(false); const [detail, setDetail] = useState<{ readonly scope: string; readonly value: PartyDetail }>(); const [preview, setPreview] = useState<{ readonly scope: string; readonly record: PartyRecord }>(); const [editing, setEditing] = useState<{ readonly scope: string; readonly kind: PartyKind; readonly detail?: PartyDetail }>(); const [failure, setFailure] = useState<{ readonly scope: string; readonly message: string }>(); const [privacyOutcome, setPrivacyOutcome] = useState<{ readonly scope: string; readonly value: PrivacyOutcome }>(); const [attempt, setAttempt] = useState(0); const [directoryRefresh, setDirectoryRefresh] = useState(0); const pending = useRef<{ readonly signature: string; readonly key: string } | undefined>(undefined); const directoryScroll = useRef<number | undefined>(undefined); const revisionFloor = useRef<{ readonly scope: string; readonly record: PartyRecord } | undefined>(undefined);
  const organisationId = props.profile.organisationId;
  const userId = props.profile.user.id;
  const handleDirectoryAccessLost = useCallback(() => {
    client.cancelPrefetches(); setDetail(undefined); setPreview(undefined);
  }, [client, setDetail, setPreview]);
  useEffect(() => () => { client.cancelPrefetches(); }, [client]);
  useEffect(() => {
    const currentRoute = parsePeopleRoute(props.hash);
    if (currentRoute.screen !== 'record' || !organisationId || currentRoute.organisationId !== organisationId) return;
    const controller = new AbortController();
    const scope = recordScopeKey(userId, organisationId, currentRoute.id);
    client.detail(currentRoute.id, controller.signal).then(value => {
      if (!controller.signal.aborted) {
        const floor = revisionFloor.current?.scope === scope ? revisionFloor.current.record : undefined;
        const problem = floor ? committedRecordProblem(value.record, { id: floor.id, kind: floor.kind, minimumRevision: floor.revision }) : undefined;
        if (problem) throw new Error(problem);
        if (revisionFloor.current?.scope === scope) revisionFloor.current = undefined;
        setDetail({ scope, value });
        setPreview(current => current?.scope === scope ? undefined : current);
        setFailure(current => current?.scope === scope ? undefined : current);
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        const accessLost = detailAccessLost(error);
        if (accessLost) { setDetail(current => current?.scope === scope ? undefined : current); client.cancelPrefetches(); }
        setPreview(current => current?.scope === scope || accessLost ? undefined : current);
        setFailure({ scope, message: errorMessage(error) });
      }
    });
    return () => { controller.abort(); };
  }, [attempt, client, props.hash, organisationId, userId]);
  const directoryScope = organisationId ? directoryScopeKey(userId, organisationId) : '';
  const recordScope = route.screen === 'record' && organisationId ? recordScopeKey(userId, organisationId, route.id) : undefined;
  const pageScope = recordScope ?? directoryScope;
  const currentEditing = editing?.scope === pageScope ? editing : undefined;
  const currentDetail = detail && detail.scope === recordScope ? detail.value : undefined;
  const currentPreview = preview && preview.scope === recordScope ? preview.record : undefined;
  const currentPrivacyOutcome = privacyOutcome && privacyOutcome.scope === recordScope ? privacyOutcome.value : undefined;
  const directoryActive = route.screen === 'directory' && currentEditing === undefined;
  const directoryKind = route.screen === 'directory' ? route.kind : 'person';
  const handlePrivacyOutcome = (outcome: PrivacyOutcome) => {
    if (!recordScope) return;
    setPrivacyOutcome({ scope: recordScope, value: outcome });
  };
  const finishPrivacyOutcome = () => {
    if (!recordScope || !currentPrivacyOutcome) return;
    setPrivacyOutcome(current => current?.scope === recordScope ? undefined : current);
    if (currentPrivacyOutcome.operation !== 'export' && (currentPrivacyOutcome.receipt.status === 'pending_purge' || currentPrivacyOutcome.receipt.status === 'completed')) {
      client.cancelPrefetches(); setDirectoryRefresh(value => value + 1); setDetail(current => current?.scope === recordScope ? undefined : current); setPreview(current => current?.scope === recordScope ? undefined : current); setFailure(current => current?.scope === recordScope ? undefined : current); props.onNavigate('#people');
    }
  };
  useLayoutEffect(() => {
    if (!directoryActive || directoryScroll.current === undefined) return;
    const top = directoryScroll.current;
    const frame = requestAnimationFrame(() => { window.scrollTo({ top, behavior: 'auto' }); });
    return () => { cancelAnimationFrame(frame); };
  }, [directoryActive]);
  if (!(props.profile.crmPeopleEnabled === true || props.profile.crmScope === 'full')) return <><PageHeader title="People" /><section className="panel"><p>People is not enabled for this agency.</p><button type="button" onClick={() => { props.onNavigate('#properties'); }}>Back to Properties</button></section></>;
  if (!organisationId) return <><PageHeader title="People" /><section className="panel"><p>Choose an organisation to open People.</p></section></>;
  if (route.screen === 'record' && route.organisationId !== organisationId) return <><PageHeader title="People" /><section className="panel"><p role="alert">This People link belongs to a different organisation.</p><button type="button" onClick={() => { props.onNavigate('#people'); }}>Back to People</button></section></>;
  const save = async (editor: { readonly scope: string; readonly kind: PartyKind; readonly detail?: PartyDetail }, data: PartyData) => {
    if (editor.kind === 'party_group' && (data as GroupData).memberPartyIds.length === 0) throw new Error('Add at least one group member.');
    const record = editor.detail?.record; const input = { ...(record ? { id: record.id, expectedRevision: record.revision } : {}), data };
    pending.current = idempotencyFor(pending.current, input);
    const saved = await client.save(editor.kind, input, pending.current.key);
    const problem = committedRecordProblem(saved, { ...(record ? { id: record.id, minimumRevision: record.revision } : {}), kind: editor.kind });
    if (problem) throw new Error(problem);
    const scope = recordScopeKey(userId, organisationId, saved.id);
    revisionFloor.current = { scope, record: saved };
    pending.current = undefined; setEditing(undefined); setDirectoryRefresh(value => value + 1);
    if (record) { setDetail(current => current?.scope === editor.scope ? undefined : current); setPreview(current => current?.scope === editor.scope ? undefined : current); setFailure(current => current?.scope === editor.scope ? undefined : current); }
    props.onNavigate(peopleRecordHash(organisationId, saved.id));
    if (record) {
      try {
        const value = await client.detail(saved.id);
        const refreshProblem = committedRecordProblem(value.record, { id: saved.id, kind: saved.kind, minimumRevision: saved.revision });
        if (refreshProblem) throw new Error(refreshProblem);
        revisionFloor.current = undefined;
        setDetail({ scope, value }); setFailure(current => current?.scope === scope ? undefined : current);
      } catch (error) {
        if (detailAccessLost(error)) client.cancelPrefetches();
        setDetail(current => current?.scope === scope ? undefined : current); setPreview(current => current?.scope === scope ? undefined : current);
        setFailure({ scope, message: errorMessage(error) });
      }
    }
  };
  const recordFailure = failure && failure.scope === recordScope ? failure.message : undefined;
  const editorContent = currentEditing ? <><PageHeader title={currentEditing.detail ? `Edit ${peopleRecordName(currentEditing.detail.record)}` : `Add ${directory[currentEditing.kind].singular}`} /><PartyEditor client={client} kind={currentEditing.kind} {...(currentEditing.detail === undefined ? {} : { record: currentEditing.detail.record })} linkedParties={currentEditing.detail?.linkedParties ?? []} onSave={data => save(currentEditing, data)} onCancel={() => { setEditing(undefined); }} /></> : null;
  let recordContent: ReactNode = null;
  if (route.screen === 'record' && !currentEditing) {
    if (!currentDetail) {
      const previewDetail: PartyDetail | undefined = currentPreview && !recordFailure ? { record: currentPreview, linkedParties: [] } : undefined;
      recordContent = <>
        <PageHeader className="people-record-header" title={previewDetail ? peopleRecordName(previewDetail.record) : 'People record'}><GhostIconButton icon="left" label="All people" className="people-back" onClick={() => { props.onNavigate('#people'); }} /></PageHeader>
        {recordFailure
          ? <><p role="alert" className="people-error">{recordFailure}</p><button type="button" className="people-secondary" onClick={() => { setFailure(undefined); setAttempt(value => value + 1); }}>Try again</button></>
          : <>{previewDetail ? <Summary detail={previewDetail} organisationId={organisationId} /> : <section className="people-summary" aria-busy="true"><h2>Contact details</h2></section>}<p role="status" className="people-status">Retrieving the latest details…</p></>}
      </>;
    } else {
      const reload = async (committed?: PartyRecord) => {
        setDirectoryRefresh(value => value + 1);
        if (committed && (
          committed.id !== currentDetail.record.id ||
          committed.kind !== currentDetail.record.kind ||
          committed.revision < currentDetail.record.revision
        )) {
          setDetail(current => current?.scope === pageScope ? undefined : current);
          const message = 'The CRM returned a different or older People record after saving.';
          setFailure({ scope: pageScope, message });
          throw new Error(message);
        }
        if (committed) revisionFloor.current = { scope: pageScope, record: committed };
        setDetail(current => current?.scope === pageScope
          ? committed ? { scope: pageScope, value: { ...current.value, record: committed } } : undefined
          : current);
        try {
          const value = await client.detail(currentDetail.record.id);
          const refreshProblem = committedRecordProblem(value.record, { id: currentDetail.record.id, kind: currentDetail.record.kind, minimumRevision: committed?.revision ?? currentDetail.record.revision });
          if (refreshProblem) throw new Error(refreshProblem);
          if (revisionFloor.current?.scope === pageScope) revisionFloor.current = undefined;
          setDetail({ scope: pageScope, value }); setFailure(current => current?.scope === pageScope ? undefined : current);
        } catch (error) {
          if (committed || detailAccessLost(error)) { setDetail(current => current?.scope === pageScope ? undefined : current); setPreview(current => current?.scope === pageScope ? undefined : current); }
          if (detailAccessLost(error)) client.cancelPrefetches();
          setFailure({ scope: pageScope, message: errorMessage(error) });
          throw error;
        }
      };
      recordContent = <RecordView key={pageScope} props={props} client={client} detail={currentDetail} {...(currentPrivacyOutcome === undefined ? {} : { privacyOutcome: currentPrivacyOutcome })} onBack={() => { setDetail(current => current?.scope === pageScope ? undefined : current); props.onNavigate(peopleDirectoryHash(currentDetail.record.kind)); }} onEdit={() => { setEditing({ scope: pageScope, kind: currentDetail.record.kind, detail: currentDetail }); }} onReload={reload} onPrivacyReceipt={handlePrivacyOutcome} onPrivacyDone={finishPrivacyOutcome} />;
    }
  }
  return <>
    <div hidden={!directoryActive} aria-hidden={!directoryActive || undefined}>
      <Directory kind={directoryKind} setKind={value => { if (value !== 'person') setArchivedOnly(false); props.onNavigate(peopleDirectoryHash(value)); }} client={client} organisationId={organisationId} scopeIdentity={directoryScope} archivedOnly={archivedOnly} setArchivedOnly={setArchivedOnly} active={directoryActive} refreshToken={directoryRefresh} onOpen={record => {
        const scope = recordScopeKey(userId, organisationId, record.id);
        directoryScroll.current = window.scrollY;
        window.scrollTo({ top: 0, behavior: 'auto' });
        setDetail(current => current?.scope === scope ? undefined : current);
        setPreview({ scope, record });
        client.prefetchDetail(record.id);
        props.onNavigate(peopleRecordHash(organisationId, record.id));
      }} onCreate={() => { directoryScroll.current = window.scrollY; setEditing({ scope: directoryScope, kind: directoryKind }); }} onAccessLost={handleDirectoryAccessLost} onStaff={() => { props.onNavigate('#people/staff'); }} />
    </div>
    {route.screen === 'staff' ? <StaffDirectory key={directoryScope} client={client} onSelectTab={value => { if (value !== 'person') setArchivedOnly(false); props.onNavigate(peopleDirectoryHash(value)); }} /> : null}
    {editorContent}
    {recordContent}
  </>;
}
