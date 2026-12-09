import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode, type SubmitEvent } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { ConfirmDialog as SharedConfirmDialog, Dialog } from '../../shared/Dialog.js';
import { errorMessage } from '../../shared/Status.js';
import { PageHeader } from '../../shared/PageHeader.js';
import {
  brochureLogoData, createSettingsClient, openConnection,
  type AgencyEmailAddress, type Appearance, type BrochureStyle, type ConnectionCapability, type ConnectionProvider, type OfficeConnection,
  type OfficeMember, type OrganisationUsage, type UsagePeriod, type VersionedBrochureStyle, type WorkspaceConversation,
} from '../../adapters/settings-client.js';
import type { AuditCursor, AuditEvent, AuditSearchFilters, AuditValue } from '../../adapters/audit-client.js';
import { canRemoveMember, connectionCapabilities, grantedConnectionCapabilities } from './model.js';
import { UsagePanel } from './UsagePanel.js';
import { ValuationLearningReview } from './ValuationLearningReview.js';
import './settings.css';

declare const DSH_FRONTEND_BUILD_TIME: string | undefined;
const buildTime = typeof DSH_FRONTEND_BUILD_TIME === 'undefined' ? undefined : DSH_FRONTEND_BUILD_TIME;

interface Confirmation { readonly title: string; readonly body: string; readonly action: string; readonly resolve: (accepted: boolean) => void }
interface InviteResult { readonly url: string; readonly expiresInDays: number }
interface SectionState<T> { readonly organisationId: string; readonly value?: T; readonly error?: string }
interface CommittedOrganisationSwitch { readonly organisationId: string; readonly name: string; readonly refreshing: boolean; readonly error?: string }
export type SettingsSection = 'account' | 'agency' | 'connections' | 'team' | 'usage' | 'history' | 'advanced';

export function settingsSectionFromHash(hash: string): SettingsSection {
  const candidate = hash.replace(/^#settings\/?/u, '');
  return (['account', 'agency', 'connections', 'team', 'usage', 'history', 'advanced'] as const).includes(candidate as SettingsSection)
    ? candidate as SettingsSection : 'account';
}

const consume = (promise: Promise<unknown>): void => { promise.catch(() => undefined); };

function SettingsConfirmDialog({ value, close }: { readonly value: Confirmation | undefined; readonly close: (accepted: boolean) => void }) {
  return <SharedConfirmDialog open={value !== undefined} title={value?.title ?? 'Confirm action'} confirmLabel={value?.action ?? 'Confirm'}
    destructive onClose={() => { close(false); }} onConfirm={() => { close(true); }}>
    <p>{value?.body}</p>
  </SharedConfirmDialog>;
}

function SettingsPanel({ title, description, children, className = '' }: { readonly title: string; readonly description?: string; readonly children: ReactNode; readonly className?: string }) {
  return <section className={`settings-card ${className}`}><header><h2>{title}</h2>{description ? <p>{description}</p> : null}</header>{children}</section>;
}

function ConnectionCard({ provider, configured, connection, elevated, busy, onConnect, onDisconnect }: {
  readonly provider: ConnectionProvider; readonly configured: boolean; readonly connection: OfficeConnection | undefined; readonly elevated: boolean; readonly busy: boolean;
  readonly onConnect: (provider: ConnectionProvider) => void; readonly onDisconnect: (provider: ConnectionProvider) => void;
}) {
  const title = provider === 'google' ? 'Google Workspace' : 'Microsoft 365';
  const active = connection?.status === 'connected';
  const problem = connection?.status === 'needs_auth';
  const status = active ? 'Connected' : problem ? 'Reconnect needed' : configured ? 'Available' : 'Not available';
  return <article className="settings-connection">
    <div className="settings-connection-provider"><div className="settings-connection-heading"><h3>{title}</h3><span className={`settings-status ${active ? 'good' : problem ? 'warning' : ''}`}>{status}</span></div><p>{provider === 'google' ? 'Gmail, Calendar, Drive, Docs, Sheets and Slides.' : 'Outlook, Calendar, OneDrive and SharePoint.'}</p></div>
    <div className="settings-connection-access">
      {active || problem ? <p className="settings-account">{connection.email}</p> : null}
      {connection?.scopes.length ? <details><summary>Granted access</summary><ul>{connection.scopes.map(scope => <li key={scope}>{scope}</li>)}</ul></details> : null}
      {!configured ? <p className="settings-help">{elevated ? 'Ask your DSH operator to enable this provider.' : 'Your administrator has not enabled this provider.'}</p> : null}
    </div>
    <div className="settings-actions">{configured ? <button type="button" className="settings-button quiet" disabled={busy} onClick={() => { onConnect(provider); }}>{active ? 'Manage access' : problem ? 'Reconnect' : 'Connect'}</button> : null}{active || problem ? <button type="button" className="settings-button text danger-text" disabled={busy} onClick={() => { onDisconnect(provider); }}>Disconnect</button> : null}</div>
  </article>;
}

function ConsentDialog({ provider, connection, elevated, close, submit }: { readonly provider: ConnectionProvider | undefined; readonly connection: OfficeConnection | undefined; readonly elevated: boolean; readonly close: () => void; readonly submit: (capabilities: readonly ConnectionCapability[]) => void }) {
  const choices = useMemo(() => provider ? connectionCapabilities(provider, elevated) : [], [provider, elevated]);
  const granted = useMemo(() => grantedConnectionCapabilities(connection?.scopes ?? []), [connection?.scopes]);
  const [selected, setSelected] = useState<ReadonlySet<ConnectionCapability>>(() => new Set(choices.filter(choice => choice.selected && !granted.has(choice.id)).map(choice => choice.id)));
  return <Dialog open={provider !== undefined} title={provider === 'google' ? 'Connect Google Workspace' : provider === 'microsoft' ? 'Connect Microsoft 365' : 'Connect an account'} onClose={close}>
    <div className="settings-consent"><p>{connection ? 'Already granted access stays connected. Choose only the additional access you want to request.' : 'Choose what DSH can access. You will review the provider’s consent screen before anything is connected.'}</p>
    <fieldset><legend className="sr-only">Access to request</legend>{choices.map(choice => {
      const alreadyGranted = granted.has(choice.id);
      return <label className={`settings-choice${alreadyGranted ? ' granted' : ''}`} key={choice.id}><input type="checkbox" checked={alreadyGranted || selected.has(choice.id)} disabled={alreadyGranted} onChange={event => { const next = new Set(selected); if (event.target.checked) next.add(choice.id); else next.delete(choice.id); setSelected(next); }} /><span><strong>{choice.title}{alreadyGranted ? <em>Already granted</em> : null}</strong><small>{choice.help}</small></span></label>;
    })}</fieldset>
    <div className="actions settings-consent-actions"><button type="button" className="secondary" onClick={close}>Cancel</button><button type="button" disabled={selected.size === 0} onClick={() => { submit([...selected]); }}>{connection ? 'Request additional access' : 'Continue to sign in'}</button></div></div>
  </Dialog>;
}

function BrochureStyleEditor({ value, busy, onSave }: { readonly value: VersionedBrochureStyle; readonly busy: boolean; readonly onSave: (value: VersionedBrochureStyle) => Promise<void> }) {
  const [style, setStyle] = useState<BrochureStyle>(value.style);
  const [error, setError] = useState<string>();
  const field = (key: keyof BrochureStyle, next: string | null) => { setStyle(current => ({ ...current, [key]: next })); };
  const logo = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; if (!file) return;
    try { field('logo', await brochureLogoData(file)); setError(undefined); } catch (error) { setError(errorMessage(error)); }
    event.target.value = '';
  };
  return <form className="settings-form" onSubmit={event => { event.preventDefault(); consume(onSave({ revision: value.revision, style }).catch((error: unknown) => { setError(errorMessage(error)); })); }}>
    <div className="settings-fields"><label>Brand name<input maxLength={80} value={style.name} onChange={event => { field('name', event.target.value); }} /></label><label>Brand colour<input type="color" value={style.colour} onChange={event => { field('colour', event.target.value); }} /></label><label>Price panel colour<input type="color" value={style.priceColour ?? '#006385'} onChange={event => { field('priceColour', event.target.value); }} /></label><label>Text colour<input type="color" value={style.textColour ?? '#363b38'} onChange={event => { field('textColour', event.target.value); }} /></label></div>
    <section className="settings-brochure-logo" aria-labelledby="settings-brochure-logo-title"><div><strong id="settings-brochure-logo-title">Brochure logo</strong><p>Used only on generated property brochures.</p></div>{style.logo ? <img src={style.logo} alt="Brochure logo preview" /> : <p className="settings-help">No brochure logo is saved.</p>}<div className="settings-logo-actions"><label className="settings-button quiet">{style.logo ? 'Replace brochure logo' : 'Choose brochure logo'}<input className="sr-only" type="file" accept="image/png,image/jpeg" disabled={busy} onChange={event => { consume(logo(event)); }} /></label>{style.logo ? <button type="button" className="settings-button text danger-text" onClick={() => { field('logo', null); }}>Remove brochure logo</button> : null}</div></section>
    {error ? <p role="alert" className="settings-error">{error}</p> : null}<div className="settings-actions"><button className="settings-button" disabled={busy}>Save brochure style</button></div>
  </form>;
}

function addressId(label: string, address: string, items: readonly AgencyEmailAddress[]): string {
  const base = (label || address.split('@')[0] || 'mailbox').toLowerCase().normalize('NFKD')
    .replaceAll(/[^a-z0-9]+/gu, '-').replaceAll(/^-+|-+$/gu, '').slice(0, 36) || 'mailbox';
  let id = base;
  for (let suffix = 2; items.some(item => item.id === id); suffix += 1) id = `${base.slice(0, Math.max(1, 39 - String(suffix).length))}-${String(suffix)}`;
  return id;
}

function EmailAddressEditor({ value, busy, onSave }: {
  readonly value: readonly AgencyEmailAddress[]; readonly busy: boolean;
  readonly onSave: (addresses: readonly AgencyEmailAddress[]) => Promise<void>;
}) {
  const [items, setItems] = useState<readonly AgencyEmailAddress[]>(value);
  const [label, setLabel] = useState('');
  const [address, setAddress] = useState('');
  const add = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextLabel = label.trim(); const nextAddress = address.trim().toLowerCase();
    setItems(current => [...current, { id: addressId(nextLabel, nextAddress, current), label: nextLabel, address: nextAddress }]);
    setLabel(''); setAddress('');
  };
  const change = (id: string, field: 'label' | 'address', next: string) => {
    setItems(current => current.map(item => item.id === id ? { ...item, [field]: next } : item));
  };
  return <div className="settings-email-addresses">
    {items.length ? <ul className="settings-email-address-list">{items.map(item => <li key={item.id}>
      <label>Menu label<input required maxLength={80} value={item.label} onChange={event => { change(item.id, 'label', event.target.value); }} /></label>
      <label>Email address<input type="email" required maxLength={254} value={item.address} onChange={event => { change(item.id, 'address', event.target.value); }} /></label>
      <button type="button" className="settings-button text danger-text" disabled={busy} onClick={() => { setItems(current => current.filter(value => value.id !== item.id)); }}>Remove</button>
    </li>)}</ul> : <p>No email addresses have been added.</p>}
    {items.length < 20 ? <form className="settings-email-add" onSubmit={add}>
      <label>Menu label<input required maxLength={80} value={label} onChange={event => { setLabel(event.target.value); }} placeholder="Naas" /></label>
      <label>Email address<input type="email" required maxLength={254} value={address} onChange={event => { setAddress(event.target.value); }} placeholder="naas@example.com" /></label>
      <button className="settings-button quiet" disabled={busy}>Add address</button>
    </form> : null}
    <div className="settings-actions"><button type="button" className="settings-button" disabled={busy} onClick={() => { consume(onSave(items)); }}>Save email addresses</button></div>
  </div>;
}

const auditLabel = (value: string): string => value
  .replaceAll('.', ' ').replaceAll('_', ' ').replace(/([a-z])([A-Z])/gu, '$1 $2')
  .replace(/\bId\b/gu, 'ID').replace(/^./u, character => character.toUpperCase());
function auditDisplay(value: AuditValue | undefined): string {
  if (value === undefined) return 'not recorded';
  if (value === null) return 'empty';
  if (typeof value === 'string') return value || 'empty';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function AuditSearch({ settings }: { readonly settings: ReturnType<typeof createSettingsClient> }) {
  const [filters, setFilters] = useState({ kind: '', recordId: '', actor: '', action: '', from: '', to: '' });
  const [applied, setApplied] = useState<AuditSearchFilters>();
  const [events, setEvents] = useState<readonly AuditEvent[]>([]); const [next, setNext] = useState<AuditCursor | null>(null);
  const [searched, setSearched] = useState(false); const [loading, setLoading] = useState(false); const [failure, setFailure] = useState<string>();
  const input = (): AuditSearchFilters => ({
    ...(filters.kind.trim() ? { kind: filters.kind.trim() } : {}), ...(filters.recordId.trim() ? { recordId: filters.recordId.trim() } : {}),
    ...(filters.actor.trim() ? { actor: filters.actor.trim() } : {}), ...(filters.action.trim() ? { action: filters.action.trim() } : {}),
    ...(filters.from ? { from: new Date(filters.from).toISOString() } : {}), ...(filters.to ? { to: new Date(filters.to).toISOString() } : {}),
  });
  const searchGeneration = useRef(0);
  const search = async (criteria: AuditSearchFilters, before?: AuditCursor) => {
    const generation = ++searchGeneration.current;
    setLoading(true); setFailure(undefined); setSearched(true);
    try {
      const result = await settings.searchAudit(criteria, before);
      if (generation !== searchGeneration.current) return;
      setEvents(current => before ? [...current, ...result.items] : result.items); setNext(result.next);
    }
    catch (error) { if (generation === searchGeneration.current) setFailure(errorMessage(error)); }
    finally { if (generation === searchGeneration.current) setLoading(false); }
  };
  return <details className="settings-card settings-details settings-audit"><summary>CRM audit history</summary><p>Search record changes and sensitive CRM actions in this organisation.</p>
    <form onSubmit={event => { event.preventDefault(); const criteria = input(); setApplied(criteria); setEvents([]); setNext(null); consume(search(criteria)); }}>
      <div className="settings-fields"><label>Record type<input value={filters.kind} maxLength={128} placeholder="person or property" onChange={event => { setFilters(current => ({ ...current, kind: event.target.value })); }} /></label><label>Record ID<input value={filters.recordId} maxLength={128} onChange={event => { setFilters(current => ({ ...current, recordId: event.target.value })); }} /></label><label>Action<input value={filters.action} maxLength={160} placeholder="updated" onChange={event => { setFilters(current => ({ ...current, action: event.target.value })); }} /></label><label>Staff ID<input value={filters.actor} maxLength={128} onChange={event => { setFilters(current => ({ ...current, actor: event.target.value })); }} /></label><label>From<input type="datetime-local" value={filters.from} onChange={event => { setFilters(current => ({ ...current, from: event.target.value })); }} /></label><label>To<input type="datetime-local" value={filters.to} onChange={event => { setFilters(current => ({ ...current, to: event.target.value })); }} /></label></div>
      <div className="settings-actions"><button className="settings-button quiet" disabled={loading}>Search audit history</button></div>
    </form>
    {failure ? <p role="alert" className="settings-error">{failure}</p> : null}
    {events.length > 0 ? <ol className="settings-audit-list">{events.map(item => { const metadata = ['operation', 'code', 'requestId'].flatMap(key => { const value = item.details?.[key]; return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? [`${auditLabel(key)}: ${String(value)}`] : []; }); return <li key={`${item.source}:${item.id}`}><header><strong>{auditLabel(item.action)}</strong><time dateTime={item.at}>{new Date(item.at).toLocaleString('en-IE')}</time></header><small>{item.actor}{item.kind && item.recordId ? ` · ${item.kind} · ${item.recordId}` : ''}</small>{metadata.length > 0 ? <p className="settings-audit-meta">{metadata.join(' · ')}</p> : null}{item.changes.length > 0 ? <dl>{item.changes.map(change => <div key={change.field}><dt>{auditLabel(change.field)}</dt><dd>{change.redacted ? 'Changed — value hidden for privacy' : <>{auditDisplay(change.before)} <span aria-hidden="true">→</span> {auditDisplay(change.after)}</>}</dd></div>)}</dl> : null}</li>; })}</ol>
      : loading ? <p role="status">Searching audit history…</p> : searched && !failure ? <p>No audit events match these filters.</p> : null}
    {next && applied && !failure ? <button type="button" className="settings-button quiet" disabled={loading} onClick={() => { consume(search(applied, next)); }}>Load earlier events</button> : null}
  </details>;
}

export function SettingsPage({ client, profile, hash, onNavigate, onLaunch, onProfileChange, onSignOut, signingOut = false }: FeatureProps & { readonly onSignOut?: () => void; readonly signingOut?: boolean }) {
  const settings = useMemo(() => createSettingsClient(client), [client]);
  const page = useRef<HTMLDivElement>(null);
  const organisationTransition = useRef(false);
  const organisation = profile.organisations.find(item => item.id === profile.organisationId);
  const role = organisation?.role ?? 'member';
  const elevated = role === 'owner' || role === 'admin';
  const valuationReviewAvailable = elevated && profile.estateAgents?.enabled === true;
  const [connectionsState, setConnectionsState] = useState<SectionState<readonly OfficeConnection[]>>();
  const [conversations, setConversations] = useState<readonly WorkspaceConversation[]>([]);
  const [historyAvailable, setHistoryAvailable] = useState(true);
  const [membersState, setMembersState] = useState<SectionState<readonly OfficeMember[]>>();
  const [usageState, setUsageState] = useState<{ readonly organisationId: string; readonly period: UsagePeriod; readonly value: OrganisationUsage | undefined; readonly error: string | undefined; readonly refreshing: boolean }>();
  const [usagePeriod, setUsagePeriod] = useState<UsagePeriod>('month');
  const usageRequest = useRef<{ readonly organisationId: string; readonly period: UsagePeriod; readonly promise: Promise<void> } | null>(null);
  const [emailAddressesState, setEmailAddressesState] = useState<SectionState<readonly AgencyEmailAddress[]>>();
  const [brochureState, setBrochureState] = useState<{ readonly organisationId: string; readonly value: VersionedBrochureStyle }>();
  const [brochureRequestedOrganisation, setBrochureRequestedOrganisation] = useState<string>();
  const [brochureFailure, setBrochureFailure] = useState<{ readonly organisationId: string; readonly message: string }>();
  const [invite, setInvite] = useState<InviteResult>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [consent, setConsent] = useState<ConnectionProvider>();
  const [committedOrganisationSwitch, setCommittedOrganisationSwitch] = useState<CommittedOrganisationSwitch>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const brochureRequest = useRef<{ readonly organisationId: string; readonly promise: Promise<void> } | null>(null);
  const settingsScope = useRef(profile.organisationId);
  const brochure = brochureState?.organisationId === profile.organisationId ? brochureState.value : undefined;
  const brochureRequested = brochureRequestedOrganisation === profile.organisationId;
  const brochureError = brochureFailure?.organisationId === profile.organisationId ? brochureFailure.message : undefined;
  const connections = connectionsState?.organisationId === profile.organisationId ? connectionsState.value : undefined;
  const connectionsError = connectionsState?.organisationId === profile.organisationId ? connectionsState.error : undefined;
  const members = membersState?.organisationId === profile.organisationId ? membersState.value : undefined;
  const membersError = membersState?.organisationId === profile.organisationId ? membersState.error : undefined;
  const usage = usageState?.organisationId === profile.organisationId ? usageState.value : undefined;
  const usageError = usageState?.organisationId === profile.organisationId ? usageState.error : undefined;
  const usageRefreshing = usageState?.organisationId === profile.organisationId && usageState.refreshing;
  const emailAddresses = emailAddressesState?.organisationId === profile.organisationId ? emailAddressesState.value : undefined;
  const emailAddressesError = emailAddressesState?.organisationId === profile.organisationId ? emailAddressesState.error : undefined;

  useEffect(() => { settingsScope.current = profile.organisationId; }, [profile.organisationId]);

  const run = useCallback(async (key: string, action: () => Promise<void>) => {
    if (organisationTransition.current && key !== 'organisation') return;
    setBusy(current => new Set(current).add(key)); setError(undefined);
    try { await action(); } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(current => { const next = new Set(current); next.delete(key); return next; }); }
  }, []);
  const selectOrganisation = useCallback((id: string) => {
    if (organisationTransition.current) return;
    const name = profile.organisations.find(item => item.id === id)?.name ?? 'your organisation';
    organisationTransition.current = true;
    page.current?.setAttribute('inert', '');
    setBusy(current => new Set(current).add('organisation')); setError(undefined);
    consume((async () => {
      try { await settings.changeOrganisation(id); }
      catch (error) {
        setError(errorMessage(error)); organisationTransition.current = false; page.current?.removeAttribute('inert');
        setBusy(current => { const next = new Set(current); next.delete('organisation'); return next; });
        return;
      }
      setCommittedOrganisationSwitch({ organisationId: id, name, refreshing: true });
      try { await onProfileChange(); }
      catch (error) { setCommittedOrganisationSwitch({ organisationId: id, name, refreshing: false, error: errorMessage(error) }); }
    })());
  }, [onProfileChange, profile.organisations, settings]);
  const retryCommittedOrganisation = useCallback(() => {
    const transition = committedOrganisationSwitch;
    if (!transition || transition.refreshing) return;
    setCommittedOrganisationSwitch({ organisationId: transition.organisationId, name: transition.name, refreshing: true });
    consume(onProfileChange().catch((error: unknown) => {
      setCommittedOrganisationSwitch(current => current?.organisationId === transition.organisationId
        ? { ...current, refreshing: false, error: errorMessage(error) } : current);
    }));
  }, [committedOrganisationSwitch, onProfileChange]);
  const confirm = useCallback((title: string, body: string, action: string) => new Promise<boolean>(resolve => { setConfirmation({ title, body, action, resolve }); }), []);
  const closeConfirmation = (accepted: boolean) => { confirmation?.resolve(accepted); setConfirmation(undefined); };
  const refreshMembers = useCallback(async () => {
    const organisationId = profile.organisationId;
    if (!elevated || !organisationId) return;
    setMembersState({ organisationId });
    try {
      const value = (await settings.listMembers(organisationId)).filter(member => member.status === 'active');
      if (settingsScope.current === organisationId) setMembersState({ organisationId, value });
    } catch (error) {
      if (settingsScope.current === organisationId) setMembersState({ organisationId, error: errorMessage(error) });
      throw error;
    }
  }, [elevated, profile.organisationId, settings]);
  const loadUsage = useCallback((period: UsagePeriod, force = false) => {
    const organisationId = profile.organisationId;
    if (!elevated || !organisationId) return;
    if (!force && usageRequest.current?.organisationId === organisationId && usageRequest.current.period === period) return;
    setUsageState(current => ({
      organisationId, period, refreshing: true, error: undefined,
      value: current?.organisationId === organisationId ? current.value : undefined,
    }));
    const request = settings.loadUsage(organisationId, period).then(value => {
      if (settingsScope.current === organisationId && usageRequest.current?.promise === request) {
        setUsageState({ organisationId, period, value, error: undefined, refreshing: false });
      }
    }).catch((error: unknown) => {
      if (settingsScope.current === organisationId && usageRequest.current?.promise === request) {
        setUsageState(current => ({
          organisationId, period, refreshing: false,
          value: current?.organisationId === organisationId ? current.value : undefined,
          error: errorMessage(error),
        }));
      }
    }).finally(() => {
      if (usageRequest.current?.promise === request) usageRequest.current = null;
    });
    usageRequest.current = { organisationId, period, promise: request };
  }, [elevated, profile.organisationId, settings]);
  const selectUsagePeriod = useCallback((period: UsagePeriod) => {
    if (period === usagePeriod) loadUsage(period, true);
    else setUsagePeriod(period);
  }, [loadUsage, usagePeriod]);
  const refreshConnections = useCallback(async () => {
    const organisationId = profile.organisationId;
    if (!organisationId) return;
    setConnectionsState({ organisationId });
    try {
      const value = await settings.loadConnections();
      if (settingsScope.current === organisationId) setConnectionsState({ organisationId, value });
    } catch (error) {
      if (settingsScope.current === organisationId) setConnectionsState({ organisationId, error: errorMessage(error) });
      throw error;
    }
  }, [profile.organisationId, settings]);
  const refreshEmailAddresses = useCallback(async () => {
    const organisationId = profile.organisationId;
    if (role !== 'owner' || !profile.agencyExperience || !organisationId) return;
    setEmailAddressesState({ organisationId });
    try {
      const value = await settings.loadEmailAddresses(organisationId);
      if (settingsScope.current === organisationId) setEmailAddressesState({ organisationId, value });
    } catch (error) {
      if (settingsScope.current === organisationId) setEmailAddressesState({ organisationId, error: errorMessage(error) });
      throw error;
    }
  }, [profile.agencyExperience, profile.organisationId, role, settings]);
  const refreshHistory = useCallback(async () => {
    const organisationId = profile.organisationId;
    if (!organisationId) return;
    try {
      const result = await settings.loadWorkspace();
      if (settingsScope.current === organisationId) { setConversations(result.conversations); setHistoryAvailable(true); }
    } catch {
      if (settingsScope.current === organisationId) setHistoryAvailable(false);
    }
  }, [profile.organisationId, settings]);
  const loadBrochure = useCallback(() => {
    if (brochure) return;
    const organisationId = profile.organisationId;
    if (!organisationId) return;
    if (brochureRequest.current?.organisationId === organisationId) return;
    setBrochureRequestedOrganisation(organisationId);
    setBrochureFailure(undefined);
    const request = settings.loadBrochureStyle().then(value => {
      if (settingsScope.current === organisationId) setBrochureState({ organisationId, value });
    }).catch((error: unknown) => {
      if (settingsScope.current === organisationId) setBrochureFailure({ organisationId, message: errorMessage(error) });
    }).finally(() => {
      if (brochureRequest.current?.promise === request) brochureRequest.current = null;
    });
    brochureRequest.current = { organisationId, promise: request };
  }, [brochure, profile.organisationId, settings]);

  useEffect(() => {
    consume(Promise.resolve().then(refreshConnections));
    consume(Promise.resolve().then(refreshHistory));
    consume(Promise.resolve().then(refreshMembers));
    consume(Promise.resolve().then(refreshEmailAddresses));
  }, [refreshConnections, refreshEmailAddresses, refreshHistory, refreshMembers]);
  const requestedSection = settingsSectionFromHash(hash);
  useEffect(() => {
    if (requestedSection === 'usage' && elevated && profile.organisationId) loadUsage(usagePeriod);
  }, [elevated, loadUsage, profile.organisationId, requestedSection, usagePeriod]);
  if (!organisation) return <PageHeader title="Choose an organisation" description="Select an organisation from your account menu before changing settings." />;
  const appearance = profile.theme?.appearance ?? 'system';
  const connection = (provider: ConnectionProvider) => connections?.find(item => item.provider === provider && item.status !== 'disconnected');
  const settingsSections: ReadonlyArray<readonly [SettingsSection, string]> = [
    ['account', 'Account & appearance'],
    ...(profile.agencyExperience || profile.crmScope || valuationReviewAvailable ? [['agency', 'Agency'] as const] : []),
    ['connections', 'Connections'],
    ...(elevated ? [['team', 'Team'] as const, ['usage', 'Usage'] as const] : []),
    ['history', 'History & audit'],
    ['advanced', 'Advanced'],
  ];
  const activeSection = settingsSections.some(([section]) => section === requestedSection) ? requestedSection : 'account';
  const show = (section: SettingsSection) => activeSection === section;

  return <>{committedOrganisationSwitch ? <section className="settings-card" aria-busy={committedOrganisationSwitch.refreshing}>
    <PageHeader title={`Opening ${committedOrganisationSwitch.name}`} />
    {committedOrganisationSwitch.refreshing ? <p role="status">Refreshing your organisation…</p> : <><p role="alert">The organisation changed, but its workspace couldn’t be loaded. {committedOrganisationSwitch.error}</p><button type="button" className="settings-button quiet" onClick={retryCommittedOrganisation}>Try again</button></>}
  </section> : null}<div ref={page} className="settings-page" aria-busy={busy.has('organisation')}
    style={committedOrganisationSwitch ? { display: 'none' } : undefined}>
    <PageHeader title="Settings" mobileShellTitle />
    <div className="settings-layout">
    <nav className="settings-navigation" aria-label="Settings sections">{settingsSections.map(([section, label]) => <a id={`settings-nav-${section}`} key={section} href={`#settings/${section}`} aria-current={activeSection === section ? 'page' : undefined} onClick={event => { event.preventDefault(); onNavigate(`#settings/${section}`); }}>{label}</a>)}</nav>
    <div className="settings-mobile-section"><label htmlFor="settings-section-select">Settings section</label><select id="settings-section-select" value={activeSection} onChange={event => { onNavigate(`#settings/${event.target.value}`); }}>{settingsSections.map(([section, label]) => <option key={section} value={section}>{label}</option>)}</select></div>
    <div className="settings-content">
    <div className="settings-section" hidden={!show('account')} aria-labelledby="settings-nav-account">
    {onSignOut ? <SettingsPanel title="Your account"><div className="settings-row"><p className="settings-account">{profile.user.email}</p><button type="button" className="settings-button quiet" disabled={signingOut} onClick={onSignOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button></div></SettingsPanel> : null}
    {profile.organisations.length > 1 ? <SettingsPanel title="Organisation"><label className="settings-select">Organisation<select value={organisation.id} disabled={busy.has('organisation')} onChange={event => { selectOrganisation(event.target.value); }}>{profile.organisations.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label></SettingsPanel> : null}
    <SettingsPanel title="Appearance"><div className="settings-row"><div><label htmlFor="appearance-mode">Colour scheme</label><p>Paper, in light or dark. System follows your device.</p></div><select id="appearance-mode" value={appearance} disabled={busy.has('appearance')} onChange={event => { const value = event.target.value as Appearance; consume(run('appearance', async () => { await settings.saveAppearance(value); await onProfileChange(); setNotice('Appearance saved.'); })); }}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></div></SettingsPanel>
    <p className="settings-build">Frontend build: {buildTime ? <time dateTime={buildTime}>{new Date(buildTime).toLocaleString('en-IE', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' })} UTC</time> : 'Development'}</p>
    </div>
    <div className="settings-section" hidden={!show('agency')}>
    <div className="settings-agency-group"><header className="settings-group-heading"><p>Brand & brochures</p><span>Control where your agency identity appears.</span></header>
    {profile.agencyExperience ? <SettingsPanel title="Agency brand" description="Manage the brand used in your agency’s marketing packs."><div className="settings-actions"><button type="button" className="settings-button quiet" onClick={() => { onNavigate('#agency-brand'); }}>Open agency brand</button></div></SettingsPanel> : null}
    {elevated ? <SettingsPanel title="Office logo" description="Used in the DSH Office header and shared workspace surfaces. Use a PNG, JPEG or WebP image up to 2 MB."><div className="settings-logo-control">{profile.officeLogoURL ? <img src={profile.officeLogoURL} alt={`${organisation.name} office logo`} /> : <p>No office logo is saved. The organisation wordmark is shown instead.</p>}<label className="settings-button quiet">{profile.officeLogoURL ? 'Replace office logo' : 'Choose office logo'}<input className="sr-only" type="file" accept="image/png,image/jpeg,image/webp" disabled={busy.has('office-logo')} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (!file) return; consume(run('office-logo', async () => { if (file.size > 2 * 1024 * 1024) throw new Error('Choose a logo up to 2 MB.'); await settings.saveOfficeLogo(file); await onProfileChange(); setNotice('Office logo saved.'); })); }} /></label>{profile.officeLogoURL ? <button type="button" className="settings-button text danger-text" disabled={busy.has('office-logo')} onClick={() => { consume(run('office-logo', async () => { if (!await confirm('Remove office logo?', 'The organisation wordmark will be shown instead.', 'Remove logo')) return; await settings.removeOfficeLogo(); await onProfileChange(); setNotice('Office logo removed.'); })); }}>Remove office logo</button> : null}</div></SettingsPanel> : null}
    {role === 'owner' && profile.crmScope ? <details className="settings-card settings-details" onToggle={event => { if (event.currentTarget.open) loadBrochure(); }}><summary>Brochure style</summary><p>Colours and the brochure logo apply to generated property brochures only.</p>{brochure ? <BrochureStyleEditor key={brochure.revision} value={brochure} busy={busy.has('brochure')} onSave={value => run('brochure', async () => { const saved = await settings.saveBrochureStyle(value); setBrochureState({ organisationId: organisation.id, value: saved }); setNotice('Brochure style saved.'); })} /> : brochureError ? <><p role="alert">{brochureError}</p><button type="button" className="settings-button quiet" onClick={loadBrochure}>Try again</button></> : brochureRequested ? <p role="status">Loading brochure style…</p> : null}</details> : null}
    </div>
    {valuationReviewAvailable ? <div className="settings-agency-group"><ValuationLearningReview key={organisation.id} client={client} confirm={confirm} /></div> : null}
    {elevated && profile.agencyExperience ? <div className="settings-agency-group"><header className="settings-group-heading"><p>Communication</p><span>Choose how agents capture notes and which addresses appear in Email.</span></header>
    <SettingsPanel title="Voice notes"><div className="settings-row"><div><p>{profile.estateAgents?.voiceEnabled ? 'Agents can record or upload notes and transcribe them.' : 'Enable recording and transcription for your agency.'}</p></div><button type="button" className="settings-button quiet" disabled={busy.has('voice')} onClick={() => { consume(run('voice', async () => { const enabled = await settings.setVoiceEnabled(!profile.estateAgents?.voiceEnabled); await onProfileChange(); setNotice(enabled ? 'Voice notes enabled.' : 'Voice notes disabled.'); })); }}>{profile.estateAgents?.voiceEnabled ? 'Disable voice notes' : 'Enable voice notes'}</button></div></SettingsPanel>
    {role === 'owner' ? <SettingsPanel title="Email addresses" description="Choose the agency addresses shown beneath Email. Connecting and granting access to each mailbox is managed separately.">{emailAddresses ? <EmailAddressEditor key={organisation.id} value={emailAddresses} busy={busy.has('email-addresses')} onSave={addresses => run('email-addresses', async () => { const saved = await settings.saveEmailAddresses(organisation.id, addresses); setEmailAddressesState({ organisationId: organisation.id, value: saved }); await onProfileChange(); setNotice('Email addresses saved.'); })} /> : emailAddressesError ? <><p role="alert">Email addresses couldn’t be loaded. {emailAddressesError}</p><button type="button" className="settings-button quiet" onClick={() => { consume(refreshEmailAddresses()); }}>Try again</button></> : <p role="status">Loading email addresses…</p>}</SettingsPanel> : null}
    </div> : null}
    </div>
    <div className="settings-section" hidden={!show('connections')}>
    <SettingsPanel title="Connections" description="Choose which email, calendar and document sources DSH can use.">{connections ? <><div className="settings-connection-list">{(['google', 'microsoft'] as const).map(provider => <ConnectionCard key={provider} provider={provider} configured={profile.providers?.[provider] ?? false} connection={connection(provider)} elevated={elevated} busy={busy.has(`connection-${provider}`)} onConnect={setConsent} onDisconnect={provider => { consume(run(`connection-${provider}`, async () => { if (!await confirm('Disconnect this account?', 'DSH will lose access to these sources. Files already saved remain until you delete them.', 'Disconnect')) return; const result = await settings.disconnect(provider); await refreshConnections(); setNotice(result); })); }} />)}</div><p className="settings-connection-note">Changes to designated calendars require separate consent when Estate CRM requests them.</p></> : connectionsError ? <><p role="alert">Connections couldn’t be loaded. {connectionsError}</p><button type="button" className="settings-button quiet" onClick={() => { consume(refreshConnections()); }}>Try again</button></> : <p role="status">Loading connections…</p>}</SettingsPanel>
    </div>
    <div className="settings-section" hidden={!show('team')}>
    {elevated ? <SettingsPanel title="Your team" description="Invite a colleague with a private link. Each person gets their own workspace."><InviteForm owner={role === 'owner'} busy={busy.has('invite')} onSubmit={(email, inviteRole) => run('invite', async () => { setInvite(await settings.createInvitation(email, inviteRole)); })} />{invite ? <div className="settings-result"><strong>Invitation ready</strong><p>Share this link with your colleague. It expires in {invite.expiresInDays} days and only works for the invited email.</p><a href={invite.url}>{invite.url}</a></div> : null}{members ? <ul className="settings-member-list">{members.map(member => <li key={member.id}><span><strong>{member.email}</strong><small>{member.role}</small></span>{canRemoveMember(role, member) ? <button type="button" className="settings-button text danger-text" disabled={busy.has(`member-${member.id}`)} onClick={() => { consume(run(`member-${member.id}`, async () => { if (!await confirm('Remove this person’s access?', 'Their active sessions and tasks will stop. Their saved work stays retained.', 'Remove access')) return; await settings.removeMember(member.id); await refreshMembers(); })); }}>Remove access</button> : null}</li>)}</ul> : membersError ? <><p role="alert">Team members couldn’t be loaded. {membersError}</p><button type="button" className="settings-button quiet" onClick={() => { consume(refreshMembers()); }}>Try again</button></> : <p role="status">Loading team members…</p>}</SettingsPanel> : null}
    </div>
    <div className="settings-section" hidden={!show('usage')}>
    {elevated && usage ? <UsagePanel value={usage} refreshing={usageRefreshing} error={usageError}
      onPeriodChange={selectUsagePeriod} onRefresh={() => { loadUsage(usagePeriod, true); }} />
      : elevated && usageError ? <section className="settings-card"><p role="alert">Usage couldn’t be loaded. {usageError}</p><button type="button" className="settings-button quiet" onClick={() => { loadUsage(usagePeriod, true); }}>Try again</button></section>
        : elevated ? <section className="settings-card"><p role="status">Loading usage…</p></section> : null}
    </div>
    <div className="settings-section" hidden={!show('history')}>
    {elevated && profile.crmScope ? <AuditSearch key={organisation.id} settings={settings} /> : null}
    {historyAvailable ? conversations.length > 0 ? <SettingsPanel title="Conversation history" description="Delete an individual saved conversation."><ul className="settings-member-list">{conversations.map(item => <li key={item.id}><span><strong>{item.title}</strong><small>{new Date(item.createdAt).toLocaleString('en-IE')}</small></span><button type="button" className="settings-button text danger-text" disabled={busy.has(`conversation-${item.id}`)} onClick={() => { consume(run(`conversation-${item.id}`, async () => { if (!await confirm('Delete this conversation?', 'Its history will be permanently removed. Any active task will stop.', 'Delete conversation')) return; await settings.deleteConversation(item.id); await refreshHistory(); setNotice('Conversation deleted.'); })); }}>Delete</button></li>)}</ul></SettingsPanel> : <SettingsPanel title="Conversation history"><div className="settings-empty"><strong>No saved conversations yet</strong><p>Conversations you keep will appear here with their saved date.</p></div></SettingsPanel> : <SettingsPanel title="Conversation history"><p role="alert">Saved conversations couldn’t be loaded.</p><button type="button" className="settings-button quiet" onClick={() => { consume(refreshHistory()); }}>Try again</button></SettingsPanel>}
    </div>
    <div className="settings-section" hidden={!show('advanced')}>
    <details className="settings-card settings-details"><summary>Workspace troubleshooting</summary><p>Restart if your workspace is not reconnecting or has not picked up an update. Saved files and conversations stay available.</p><button type="button" className="settings-button quiet" disabled={busy.has('restart')} onClick={() => { consume(run('restart', async () => { if (!await confirm('Restart workspace?', 'Any active task will stop. Your saved files and conversations will be kept.', 'Restart workspace')) return; await settings.stopWorkspace(); await onLaunch({}); })); }}>Restart workspace</button></details>
    <SettingsPanel title="Delete saved work" description="Permanently remove files and conversation history from this organisation’s workspace. Your account and connections remain." className="settings-danger-zone"><button type="button" className="settings-button danger" disabled={busy.has('delete-workspace')} onClick={() => { consume(run('delete-workspace', async () => { if (!await confirm('Delete all saved work?', 'This permanently removes files and conversation history. Any active task will stop. Your account and office connections stay available.', 'Delete all saved work')) return; await settings.deleteWorkspace(); onNavigate(profile.agencyExperience ? '#today' : '#work'); setNotice('Workspace data deleted. A new empty workspace is ready.'); })); }}>Delete workspace data</button></SettingsPanel>
    </div>
    </div>
    </div>
    {notice ? <p className="settings-toast" role="status">{notice}</p> : null}{error ? <p className="settings-toast error" role="alert">{error}</p> : null}
    <ConsentDialog key={consent ?? 'closed'} provider={consent} connection={consent ? connection(consent) : undefined} elevated={elevated} close={() => { setConsent(undefined); }} submit={capabilities => { const provider = consent; setConsent(undefined); if (!provider) return; consume(run(`connection-${provider}`, async () => { openConnection(await settings.beginConnection(provider, capabilities)); })); }} />
    <SettingsConfirmDialog value={confirmation} close={closeConfirmation} />
  </div></>;
}

function InviteForm({ owner, busy, onSubmit }: { readonly owner: boolean; readonly busy: boolean; readonly onSubmit: (email: string, role: 'admin' | 'member') => Promise<void> }) {
  const [email, setEmail] = useState(''); const [role, setRole] = useState<'admin' | 'member'>('member');
  const submit = (event: SubmitEvent<HTMLFormElement>) => { event.preventDefault(); consume(onSubmit(email, role)); };
  return <form className="settings-invite" onSubmit={submit}><label>Email address<input type="email" autoComplete="email" required value={email} onChange={event => { setEmail(event.target.value); }} placeholder="colleague@company.com" /></label><label>Role<select value={role} onChange={event => { setRole(event.target.value as 'admin' | 'member'); }}><option value="member">Member</option>{owner ? <option value="admin">Administrator</option> : null}</select></label><button className="settings-button quiet" disabled={busy}>Create invitation</button></form>;
}

export default SettingsPage;
