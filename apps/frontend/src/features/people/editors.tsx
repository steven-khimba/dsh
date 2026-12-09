import { useEffect, useId, useRef, useState } from 'react';
import type { ContactPoint, GroupData, LinkedRecord, OrganisationData, PartyData, PartyKind, PartyRecord, PeopleClient, PersonData, PostalAddress } from '../../adapters/people-client.js';
import { peopleRecordName } from '../../adapters/people-client.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { emptyData, errorMessage } from './model.js';

const channels = [['', 'No preference recorded'], ['email', 'Email'], ['telephone', 'Telephone'], ['post', 'Post'], ['none', 'None']] as const;
const verification = ['unverified', 'extracted', 'reviewed', 'confirmed', 'disputed'] as const;
const entityTypes = ['company', 'partnership', 'trust', 'public_body', 'charity', 'other'] as const;
const groupPurposes = ['purchasers', 'owners', 'applicants', 'tenants', 'other'] as const;
const entityTypeLabels: Readonly<Record<string, string>> = { company: 'Company', partnership: 'Partnership', trust: 'Trust', public_body: 'Public body', charity: 'Charity', other: 'Other' };
const groupPurposeLabels: Readonly<Record<string, string>> = { purchasers: 'Purchasers', owners: 'Owners', applicants: 'Applicants', tenants: 'Tenants', other: 'Other' };
const nullable = (value: string): string | null => value.trim() || null;
const selectedName = (record: PartyRecord | LinkedRecord): string => record.kind !== 'property' && 'revision' in record ? peopleRecordName(record) : record.name;

export interface ExternalSourceRow { readonly id: string; readonly name: string; readonly value: string }

export function externalSourceRows(values: Readonly<Record<string, string>>): readonly ExternalSourceRow[] {
  return Object.entries(values).map(([name, value], index) => ({ id: `existing-${String(index)}`, name, value }));
}

export function appendExternalSourceRow(rows: readonly ExternalSourceRow[], id: string = crypto.randomUUID()): readonly ExternalSourceRow[] {
  const names = new Set(rows.map(row => row.name));
  let index = 1;
  while (names.has(`source-${String(index)}`)) index += 1;
  return [...rows, { id, name: `source-${String(index)}`, value: '' }];
}

export function serialiseExternalSourceRows(rows: readonly ExternalSourceRow[]): Readonly<Record<string, string>> {
  const entries = rows.map(row => [row.name.trim(), row.value.trim()] as const);
  if (new Set(entries.map(([name]) => name)).size !== entries.length) throw new Error('Use a different name for each external source.');
  return Object.fromEntries(entries);
}

interface TextListProps {
  readonly title: string;
  readonly values: readonly string[];
  readonly onChange: (value: readonly string[]) => void;
  readonly max?: number;
  readonly multiline?: boolean;
  readonly suggestions?: readonly { readonly id: string; readonly name: string }[];
}

function TextList({ title, values, onChange, max = 20, multiline = false, suggestions = [] }: TextListProps) {
  const listId = useId();
  const set = (index: number, value: string) => { onChange(values.map((entry, position) => position === index ? value : entry)); };
  return <fieldset className="people-fieldset"><legend>{title}</legend>
    {values.map((value, index) => <div className="people-repeat" key={`${title}-${String(index)}`}>
      <label>{title.replace(/s$/u, '')}{multiline
        ? <textarea rows={2} maxLength={300} required value={value} onChange={event => { set(index, event.currentTarget.value); }} />
        : <input required maxLength={300} list={suggestions.length ? listId : undefined} value={value} onChange={event => { set(index, event.currentTarget.value); }} />}</label>
      <GhostIconButton type="button" className="people-text-button" icon="remove" label={`Remove ${title === 'Aliases' ? 'alias' : title.replace(/s$/u, '').toLowerCase()} ${String(index + 1)}`} onClick={() => { onChange(values.filter((_, position) => position !== index)); }} />
    </div>)}
    {suggestions.length > 0 && <datalist id={listId}>{suggestions.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</datalist>}
    <button type="button" className="people-secondary" disabled={values.length >= max} onClick={() => { onChange([...values, '']); }}>Add {title.replace(/s$/u, '').toLowerCase()}</button>
  </fieldset>;
}

function ContactEditor({ title, values, onChange, staff }: {
  readonly title: 'Email addresses' | 'Telephone numbers'; readonly values: readonly ContactPoint[];
  readonly onChange: (value: readonly ContactPoint[]) => void; readonly staff: readonly { readonly id: string; readonly name: string }[];
}) {
  const staffId = useId();
  const inputType = title === 'Email addresses' ? 'email' : 'tel';
  const update = (index: number, patch: Partial<ContactPoint>) => { onChange(values.map((entry, position) => position === index ? { ...entry, ...patch } : entry)); };
  return <fieldset className="people-fieldset"><legend>{title}</legend>
    {values.map((contact, index) => <div className="people-card" key={`${title}-${String(index)}`}>
      <div className="people-grid">
        <label>{title === 'Email addresses' ? 'Email' : 'Telephone'}<input type={inputType} maxLength={320} required value={contact.value} onChange={event => { update(index, { value: event.currentTarget.value }); }} /></label>
        <label>Label<input placeholder="Home, work or mobile" value={contact.label ?? ''} onChange={event => { update(index, { label: nullable(event.currentTarget.value) }); }} /></label>
      </div>
      <label className="people-check"><input type="checkbox" checked={contact.preferred} onChange={event => { onChange(values.map((entry, position) => ({ ...entry, preferred: position === index ? event.currentTarget.checked : false }))); }} />Preferred</label>
      <details><summary>Source and verification{contact.provenance !== null ? ' recorded' : ''}</summary>
        <div className="people-grid">
          <label>Source<input maxLength={100} value={contact.provenance?.source ?? ''} onChange={event => { update(index, { provenance: event.currentTarget.value ? { source: event.currentTarget.value, sourceReference: contact.provenance?.sourceReference ?? null, verificationStatus: contact.provenance?.verificationStatus ?? 'unverified', verifiedBy: contact.provenance?.verifiedBy ?? null, verifiedAt: contact.provenance?.verifiedAt ?? null } : null }); }} /></label>
          <label>Source reference<input value={contact.provenance?.sourceReference ?? ''} onChange={event => { update(index, { provenance: { source: contact.provenance?.source ?? '', sourceReference: nullable(event.currentTarget.value), verificationStatus: contact.provenance?.verificationStatus ?? 'unverified', verifiedBy: contact.provenance?.verifiedBy ?? null, verifiedAt: contact.provenance?.verifiedAt ?? null } }); }} /></label>
          <label>Verification status<select value={contact.provenance?.verificationStatus ?? 'unverified'} onChange={event => { update(index, { provenance: { source: contact.provenance?.source ?? '', sourceReference: contact.provenance?.sourceReference ?? null, verificationStatus: event.currentTarget.value, verifiedBy: contact.provenance?.verifiedBy ?? null, verifiedAt: contact.provenance?.verifiedAt ?? null } }); }}>{verification.map(value => <option value={value} key={value}>{value}</option>)}</select></label>
          <label>Verified by (staff ID)<input list={staffId} value={contact.provenance?.verifiedBy ?? ''} onChange={event => { update(index, { provenance: { source: contact.provenance?.source ?? '', sourceReference: contact.provenance?.sourceReference ?? null, verificationStatus: contact.provenance?.verificationStatus ?? 'unverified', verifiedBy: nullable(event.currentTarget.value), verifiedAt: contact.provenance?.verifiedAt ?? null } }); }} /></label>
          <label>Verified at (UTC)<input placeholder="2026-11-10T12:30:00Z" value={contact.provenance?.verifiedAt ?? ''} onChange={event => { update(index, { provenance: { source: contact.provenance?.source ?? '', sourceReference: contact.provenance?.sourceReference ?? null, verificationStatus: contact.provenance?.verificationStatus ?? 'unverified', verifiedBy: contact.provenance?.verifiedBy ?? null, verifiedAt: nullable(event.currentTarget.value) } }); }} /></label>
        </div>
      </details>
      <GhostIconButton type="button" className="people-text-button" icon="remove" label={`Remove ${title === 'Email addresses' ? 'email address' : 'telephone number'} ${contact.value || String(index + 1)}`} onClick={() => { onChange(values.filter((_, position) => position !== index)); }} />
    </div>)}
    <datalist id={staffId}>{staff.map(member => <option value={member.id} key={member.id}>{member.name}</option>)}</datalist>
    <button type="button" className="people-secondary" disabled={values.length >= 20} onClick={() => { onChange([...values, { value: '', label: null, preferred: false, provenance: null }]); }}>Add {title === 'Email addresses' ? 'email' : 'telephone'}</button>
  </fieldset>;
}

function AddressEditor({ values, onChange }: { readonly values: readonly PostalAddress[]; readonly onChange: (value: readonly PostalAddress[]) => void }) {
  const update = (index: number, patch: Partial<PostalAddress>) => { onChange(values.map((entry, position) => position === index ? { ...entry, ...patch } : entry)); };
  return <fieldset className="people-fieldset"><legend>Postal addresses</legend>
    {values.map((address, index) => <div className="people-card" key={`address-${String(index)}`}>
      <TextList title="Address lines" max={5} values={address.lines} onChange={lines => { update(index, { lines }); }} />
      <div className="people-grid">
        <label>Locality or townland<input value={address.localityOrTownland ?? ''} onChange={event => { update(index, { localityOrTownland: nullable(event.currentTarget.value) }); }} /></label>
        <label>Town or city<input value={address.townOrCity ?? ''} onChange={event => { update(index, { townOrCity: nullable(event.currentTarget.value) }); }} /></label>
        <label>County or region<input value={address.countyOrRegion ?? ''} onChange={event => { update(index, { countyOrRegion: nullable(event.currentTarget.value) }); }} /></label>
        <label>Eircode or postal code<input value={address.postalCode ?? ''} onChange={event => { update(index, { postalCode: nullable(event.currentTarget.value) }); }} /></label>
        <label>Country code<input required maxLength={2} pattern="[A-Za-z]{2}" value={address.countryCode} onChange={event => { update(index, { countryCode: event.currentTarget.value.toUpperCase() }); }} /></label>
      </div>
      <GhostIconButton type="button" className="people-text-button" icon="remove" label={`Remove postal address ${String(index + 1)}`} onClick={() => { onChange(values.filter((_, position) => position !== index)); }} />
    </div>)}
    <button type="button" className="people-secondary" disabled={values.length >= 20} onClick={() => { onChange([...values, { lines: [''], localityOrTownland: null, townOrCity: null, countyOrRegion: null, postalCode: null, countryCode: 'IE' }]); }}>Add address</button>
  </fieldset>;
}

function PartyPicker({ client, values, initial, peopleOnly, excludeId, onChange }: {
  readonly client: PeopleClient; readonly values: readonly string[]; readonly initial: readonly LinkedRecord[];
  readonly peopleOnly: boolean; readonly excludeId?: string; readonly onChange: (ids: readonly string[]) => void;
}) {
  const [known, setKnown] = useState<readonly (PartyRecord | LinkedRecord)[]>(initial);
  const [query, setQuery] = useState(''); const [results, setResults] = useState<readonly PartyRecord[]>([]);
  const [busy, setBusy] = useState(false); const [failure, setFailure] = useState<string>();
  const searchGeneration = useRef(0); const searchAbort = useRef<AbortController | undefined>(undefined);
  const selected = values.map(id => known.find(record => record.id === id) ?? { id, kind: 'person' as const, name: id });
  const invalidateSearch = () => {
    searchGeneration.current += 1; searchAbort.current?.abort(); searchAbort.current = undefined;
    setResults([]); setBusy(false);
  };
  useEffect(() => () => { searchGeneration.current += 1; searchAbort.current?.abort(); }, [client]);
  const search = async () => {
    const term = query.trim(); if (!term) { invalidateSearch(); return; }
    const generation = ++searchGeneration.current; searchAbort.current?.abort();
    const controller = new AbortController(); searchAbort.current = controller;
    setBusy(true); setResults([]); setFailure(undefined);
    try {
      const found = peopleOnly ? await client.searchPeople(term, 12, controller.signal) : await client.searchParties(term, 12, controller.signal);
      const candidates = found.filter(record => record.id !== excludeId && !values.includes(record.id));
      if (generation === searchGeneration.current) {
        setKnown(current => [...current, ...candidates.filter(candidate => !current.some(record => record.id === candidate.id))]);
        setResults(candidates);
      }
    } catch (error) {
      if (generation === searchGeneration.current && !controller.signal.aborted) setFailure(errorMessage(error));
    } finally {
      if (generation === searchGeneration.current) { searchAbort.current = undefined; setBusy(false); }
    }
  };
  return <div className="people-picker">
    {selected.length > 0 && <ul>{selected.map(record => <li key={record.id}><span><strong>{selectedName(record)}</strong><small>{record.kind.replaceAll('_', ' ')}</small></span><GhostIconButton type="button" className="people-text-button" icon="remove" label={`Remove ${selectedName(record)}`} onClick={() => { onChange(values.filter(id => id !== record.id)); }} /></li>)}</ul>}
    <div className="people-search-row"><label>Find {peopleOnly ? 'a person' : 'a party'}<input type="search" value={query} onChange={event => { invalidateSearch(); setQuery(event.currentTarget.value); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); search().catch(() => undefined); } }} /></label><button type="button" className="people-secondary" disabled={busy || !query.trim()} onClick={() => { search().catch(() => undefined); }}>{busy ? 'Searching…' : 'Search'}</button></div>
    {failure && <p role="alert">{failure}</p>}
    {results.length > 0 && <ul className="people-candidates">{results.map(record => <li key={record.id}><button type="button" onClick={() => { onChange([...values, record.id]); setResults(current => current.filter(item => item.id !== record.id)); }}>{peopleRecordName(record)} <small>{record.kind.replaceAll('_', ' ')}</small></button></li>)}</ul>}
  </div>;
}

function PersonEditor({ data, setData, staff, documents, external, setExternal }: { readonly data: PersonData; readonly setData: (data: PersonData) => void; readonly staff: readonly { readonly id: string; readonly name: string }[]; readonly documents: readonly { readonly id: string; readonly filename: string }[]; readonly external: readonly ExternalSourceRow[]; readonly setExternal: (rows: readonly ExternalSourceRow[]) => void }) {
  const patch = (value: Partial<PersonData>) => { setData({ ...data, ...value }); };
  return <>
    <fieldset className="people-fieldset"><legend>Name and assignment</legend><div className="people-grid">
      <label>Display name<input autoFocus required maxLength={300} value={data.displayName} onChange={event => { patch({ displayName: event.currentTarget.value }); }} /></label>
      <label>Given name<input value={data.givenName ?? ''} onChange={event => { patch({ givenName: nullable(event.currentTarget.value) }); }} /></label>
      <label>Family name<input value={data.familyName ?? ''} onChange={event => { patch({ familyName: nullable(event.currentTarget.value) }); }} /></label>
      <label>Assigned staff<select value={data.assignedStaffId ?? ''} onChange={event => { patch({ assignedStaffId: nullable(event.currentTarget.value) }); }}><option value="">Unassigned</option>{staff.map(member => <option value={member.id} key={member.id}>{member.name}</option>)}</select></label>
      <label>Preferred contact channel<select value={data.preferredChannel ?? ''} onChange={event => { patch({ preferredChannel: nullable(event.currentTarget.value) }); }}>{channels.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
    </div></fieldset>
    <ContactEditor title="Email addresses" values={data.emails} staff={staff} onChange={emails => { patch({ emails }); }} />
    <ContactEditor title="Telephone numbers" values={data.telephones} staff={staff} onChange={telephones => { patch({ telephones }); }} />
    <AddressEditor values={data.addresses} onChange={addresses => { patch({ addresses }); }} />
    <details className="people-advanced"><summary>Source, aliases and communication records</summary>
      <fieldset className="people-fieldset"><legend>Source and aliases</legend><label>Source<input value={data.source ?? ''} onChange={event => { patch({ source: nullable(event.currentTarget.value) }); }} /></label>
        <TextList title="Aliases" max={50} values={data.aliases} onChange={aliases => { patch({ aliases }); }} />
        <fieldset className="people-fieldset"><legend>External source identifiers</legend>{external.map((row, index) => <div className="people-repeat" key={row.id}><label>Source name<input required maxLength={100} value={row.name} onChange={event => { setExternal(external.map((current, position) => position === index ? { ...current, name: event.currentTarget.value } : current)); }} /></label><label>External ID<input required maxLength={500} value={row.value} onChange={event => { setExternal(external.map((current, position) => position === index ? { ...current, value: event.currentTarget.value } : current)); }} /></label><GhostIconButton type="button" className="people-text-button" icon="remove" label={`Remove external identifier ${row.name || String(index + 1)}`} onClick={() => { setExternal(external.filter((_, position) => position !== index)); }} /></div>)}<button type="button" className="people-secondary" disabled={external.length >= 100} onClick={() => { setExternal(appendExternalSourceRow(external)); }}>Add external identifier</button></fieldset>
      </fieldset>
      <TextList title="Objections" multiline values={data.objections} onChange={objections => { patch({ objections }); }} />
      <TextList title="Processing purposes" multiline values={data.processingPurposes} onChange={processingPurposes => { patch({ processingPurposes }); }} />
      <TextList title="Consent evidence documents" max={50} values={data.consentEvidenceDocumentIds} suggestions={documents.map(file => ({ id: file.id, name: file.filename }))} onChange={consentEvidenceDocumentIds => { patch({ consentEvidenceDocumentIds }); }} />
    </details>
  </>;
}

export function PartyEditor({ client, kind, record, linkedParties, onSave, onCancel }: {
  readonly client: PeopleClient; readonly kind: PartyKind; readonly record?: PartyRecord; readonly linkedParties: readonly LinkedRecord[];
  readonly onSave: (data: PartyData) => Promise<void>; readonly onCancel: () => void;
}) {
  const [data, setData] = useState<PartyData>(record?.data ?? emptyData(kind));
  const [external, setExternal] = useState<readonly ExternalSourceRow[]>(externalSourceRows(kind === 'person' ? (record?.data as PersonData | undefined)?.externalSourceIds ?? {} : {}));
  const [staff, setStaff] = useState<readonly { readonly id: string; readonly name: string }[]>([]);
  const [documents, setDocuments] = useState<readonly { readonly id: string; readonly filename: string }[]>([]);
  const [busy, setBusy] = useState(false); const [failure, setFailure] = useState<string>();
  useEffect(() => {
    if (kind !== 'person') return;
    const controller = new AbortController();
    client.staff(controller.signal).then(setStaff).catch((error: unknown) => { if (!controller.signal.aborted) setFailure(errorMessage(error)); });
    if (record) client.consentDocuments(record.id, controller.signal).then(documents => { if (!controller.signal.aborted) setDocuments(documents); }).catch(() => undefined);
    return () => { controller.abort(); };
  }, [client, kind, record]);
  const submit = async () => { setBusy(true); setFailure(undefined); try { const saved = kind === 'person' ? { ...(data as PersonData), externalSourceIds: serialiseExternalSourceRows(external) } : data; await onSave(saved); } catch (error) { setFailure(errorMessage(error)); } finally { setBusy(false); } };
  return <form className="people-form panel" onSubmit={event => { event.preventDefault(); submit().catch(() => undefined); }}>
    {kind === 'person' ? <PersonEditor data={data as PersonData} setData={setData} staff={staff} documents={documents} external={external} setExternal={setExternal} />
      : kind === 'organisation' ? (() => { const organisation = data as OrganisationData; const patch = (value: Partial<OrganisationData>) => { setData({ ...organisation, ...value }); }; return <>
        <fieldset className="people-fieldset"><legend>Organisation</legend><div className="people-grid"><label>Legal name<input autoFocus required maxLength={300} value={organisation.legalName} onChange={event => { patch({ legalName: event.currentTarget.value }); }} /></label><label>Trading name<input maxLength={300} value={organisation.tradingName ?? ''} onChange={event => { patch({ tradingName: nullable(event.currentTarget.value) }); }} /></label><label>Entity type<select value={organisation.entityType} onChange={event => { patch({ entityType: event.currentTarget.value }); }}>{entityTypes.map(value => <option value={value} key={value}>{entityTypeLabels[value]}</option>)}</select></label></div></fieldset>
        <fieldset className="people-fieldset"><legend>Registration</legend><div className="people-grid"><label>Jurisdiction<input value={organisation.registrationJurisdiction ?? ''} onChange={event => { patch({ registrationJurisdiction: nullable(event.currentTarget.value) }); }} /></label><label>Registration number<input value={organisation.registrationNumber ?? ''} onChange={event => { patch({ registrationNumber: nullable(event.currentTarget.value) }); }} /></label></div></fieldset>
        <ContactEditor title="Email addresses" values={organisation.emails} staff={staff} onChange={emails => { patch({ emails }); }} /><ContactEditor title="Telephone numbers" values={organisation.telephones} staff={staff} onChange={telephones => { patch({ telephones }); }} /><AddressEditor values={organisation.addresses} onChange={addresses => { patch({ addresses }); }} />
        <fieldset className="people-fieldset"><legend>Associated people</legend><p>Connect directors, contacts or other people represented by this organisation.</p><PartyPicker client={client} values={organisation.associatedPersonIds} initial={linkedParties} peopleOnly onChange={associatedPersonIds => { patch({ associatedPersonIds }); }} /></fieldset>
      </>; })()
        : (() => { const group = data as GroupData; const patch = (value: Partial<GroupData>) => { setData({ ...group, ...value }); }; return <><fieldset className="people-fieldset"><legend>Group</legend><div className="people-grid"><label>Group name<input autoFocus required maxLength={300} value={group.name} onChange={event => { patch({ name: event.currentTarget.value }); }} /></label><label>Purpose<select value={group.purpose} onChange={event => { patch({ purpose: event.currentTarget.value }); }}>{groupPurposes.map(value => <option value={value} key={value}>{groupPurposeLabels[value]}</option>)}</select></label></div></fieldset><fieldset className="people-fieldset"><legend>Members</legend><p>A group represents parties acting together. Add at least one person, organisation or group.</p><PartyPicker client={client} values={group.memberPartyIds} initial={linkedParties} peopleOnly={false} {...(record === undefined ? {} : { excludeId: record.id })} onChange={memberPartyIds => { patch({ memberPartyIds }); }} /></fieldset></>; })()}
    {failure && <p role="alert" className="people-error">{failure}</p>}
    <div className="people-actions people-editor-actions"><button type="submit" disabled={busy}>{busy ? 'Saving…' : record ? 'Save changes' : `Create ${kind === 'party_group' ? 'group' : kind}`}</button><button type="button" data-office-back data-office-back-keep className="people-secondary" disabled={busy} onClick={onCancel}>Cancel</button></div>
  </form>;
}
