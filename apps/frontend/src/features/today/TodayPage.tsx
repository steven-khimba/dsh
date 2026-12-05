import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import type { TodayAttentionItem, TodayResponse, TodaySectionId, TodayWorkItem } from '../../contracts/account.js';
import { isTodayResponse } from '../../contracts/account.js';
import { propertyDraftInstruction } from '../../contracts/property-drafts.js';
import { OfficeRequestError, type OfficeClient } from '../../adapters/office-client.js';
import { usePanelActive } from '../../adapters/panel-activity.js';
import { errorMessage } from '../../shared/Status.js';
import { encodeEntityRouteSegment } from '../../contracts/entity-route.js';
import { TodoSummary } from './TodoSummary.js';
import { TenancyAttention } from './TenancyAttention.js';
import { GhostIconButton, GhostIconLink } from '../../shared/GhostIconButton.js';
import { VisibilityBadge } from '../../shared/VisibilityBadge.js';
import './today.css';

const labels = {
  attention: ['Up next', 'A few things to move forward.', 'You’re all caught up.'],
  work: ['Pick up where you left off', 'Your recent conversations and drafts', 'Start a conversation and you can pick it up here.'],
  schedule: ['Coming up', 'Your scheduled tasks', 'Nothing scheduled for the next seven days.'],
} as const;

const TODAY_CACHE_TTL_MS = 60_000;
interface TodayCacheEntry {
  readonly scope: string;
  readonly response: TodayResponse;
  readonly savedAt: number;
}

// The organisation-scoped client owns this cache. The WeakMap keeps private
// summaries out of browser storage and makes them unreachable when sign-out or
// an organisation change replaces and disposes that client.
const todayCache = new WeakMap<OfficeClient, Map<TodaySectionId, TodayCacheEntry>>();

function cacheScope(props: FeatureProps): string {
  return JSON.stringify([props.profile.user.id, props.profile.organisationId]);
}

function cachedToday(client: OfficeClient, scope: string, id: TodaySectionId): TodayResponse | undefined {
  const entries = todayCache.get(client);
  const entry = entries?.get(id);
  if (!entry) return undefined;
  if (entry.scope !== scope || Date.now() - entry.savedAt > TODAY_CACHE_TTL_MS) {
    entries?.delete(id);
    return undefined;
  }
  return entry.response;
}

function rememberToday(client: OfficeClient, scope: string, response: TodayResponse): void {
  const entries = todayCache.get(client) ?? new Map<TodaySectionId, TodayCacheEntry>();
  entries.set(response.section, { scope, response, savedAt: Date.now() });
  todayCache.set(client, entries);
}

export function displayTime(value: string | number | undefined, timeZone?: string): string {
  if (value === undefined) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  try { return new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium', timeStyle: 'short', ...(timeZone ? { timeZone } : {}) }).format(date); }
  catch { return ''; }
}

export function displayRecentTime(value: number, now = new Date()): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
  const day = date.toDateString() === now.toDateString() ? 'Today' : date.toDateString() === yesterday.toDateString() ? 'Yesterday'
    : new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'short' }).format(date);
  return `${day}, ${new Intl.DateTimeFormat('en-IE', { hour: '2-digit', minute: '2-digit' }).format(date)}`;
}

interface ContinuedWork {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly href?: string;
  readonly hasDraft?: boolean;
  readonly files?: TodayWorkItem['files'];
}

export function attentionDestination(organisationId: string, propertyId: string, stage: TodayAttentionItem['stage']): string {
  const tab = { details: 'overview', assets: 'marketing/sources', campaign: 'marketing/campaign' }[stage];
  return `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(propertyId)}/${tab}`;
}

/** Combine private draft summaries with their chats without revealing draft contents. */
export function continuedWork(response: TodayResponse, organisationId: string): readonly ContinuedWork[] {
  const chats = new Map<string, ContinuedWork>();
  for (const item of response.items) {
    if ('updatedAt' in item) chats.set(item.id, item);
  }
  const drafts: ContinuedWork[] = [];
  const propertyTabs: Readonly<Record<string, string>> = { 'property-details': 'overview', 'property-facts': 'overview', marketing: 'marketing', transcript: 'documents' };
  for (const draft of response.drafts ?? []) {
    const updatedAt = draft.updatedAt * 1000;
    if (draft.kind === 'chat' && draft.resourceId) {
      const chat = chats.get(draft.resourceId);
      chats.set(draft.resourceId, { ...chat, id: draft.resourceId, title: chat?.title ?? 'Unsent chat message', updatedAt: Math.max(chat?.updatedAt ?? 0, updatedAt), hasDraft: true });
      continue;
    }
    let href: string | undefined;
    let title = 'Private draft';
    const tab = propertyTabs[draft.kind];
    if (tab && draft.resourceId) {
      const instructionId = draft.kind === 'property-details' ? propertyDraftInstruction(draft.id) : undefined;
      href = instructionId
        ? `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(draft.resourceId)}/instructions/${encodeEntityRouteSegment(instructionId)}/overview`
        : `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(draft.resourceId)}/${tab}`;
      title = draft.kind === 'marketing' ? 'Marketing draft' : draft.kind === 'transcript' ? 'Transcript draft' : 'Property draft';
    } else if (draft.kind === 'property-create') { href = '#properties/new'; title = 'New property'; }
    else if (draft.kind === 'brand') { href = '#agency-brand'; title = 'Agency brand'; }
    else if (draft.kind === 'schedule') { href = '#scheduled'; title = 'Scheduled task'; }
    if (href) drafts.push({ id: draft.id, title, updatedAt, href, hasDraft: true });
  }
  return [...chats.values(), ...drafts].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5);
}

function Section({ id, refreshToken = 0, compact = true, ...props }: FeatureProps & { readonly id: TodaySectionId; readonly refreshToken?: number; readonly compact?: boolean }) {
  const scope = cacheScope(props);
  const sectionElement = useRef<HTMLElement>(null);
  const focusedBeforeUpdate = useRef<HTMLElement | null>(null);
  const [snapshotState, setSnapshotState] = useState<{ readonly scope: string; readonly response: TodayResponse } | undefined>(() => {
    const response = cachedToday(props.client, scope, id);
    return response ? { scope, response } : undefined;
  });
  // Profile changes can arrive before React replaces the organisation-scoped
  // client. Never render a prior identity's snapshot during that transition.
  const snapshot = snapshotState?.scope === scope ? snapshotState.response : undefined;
  const [failureState, setFailureState] = useState<{ readonly scope: string; readonly message: string }>();
  const failure = failureState?.scope === scope ? failureState.message : undefined;
  const [refresh, setRefresh] = useState(0);
  const [loadingState, setLoadingState] = useState({ scope, value: true });
  const loading = loadingState.scope === scope ? loadingState.value : true;
  const [expandedScope, setExpandedScope] = useState<string>();
  const expanded = expandedScope === scope;
  const [launching, setLaunching] = useState(false);
  const [launchFailure, setLaunchFailure] = useState<string>();
  const { client, profile, onNavigate, onLaunch } = props;
  useEffect(() => {
    const abort = new AbortController();
    client.request<unknown>(`/api/today?section=${id}`, { signal: abort.signal }).then(value => {
      if (!isTodayResponse(value, id)) throw new Error('The Today response could not be read.');
      if (!abort.signal.aborted) {
        const focused = document.activeElement;
        focusedBeforeUpdate.current = focused instanceof HTMLElement && sectionElement.current?.contains(focused) ? focused : null;
        rememberToday(client, scope, value); setSnapshotState({ scope, response: value }); setFailureState(undefined); }
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      if (error instanceof OfficeRequestError && ([401, 403, 404].includes(error.status) || error.code === 'organisation_changed')) {
        todayCache.delete(client);
        setSnapshotState(undefined);
      }
      setFailureState({ scope, message: errorMessage(error) });
    }).finally(() => { if (!abort.signal.aborted) setLoadingState({ scope, value: false }); });
    return () => { abort.abort(); };
  }, [client, id, refresh, refreshToken, scope]);
  useLayoutEffect(() => {
    const focused = focusedBeforeUpdate.current;
    focusedBeforeUpdate.current = null;
    if (focused && !focused.isConnected && document.activeElement === document.body) {
      const action = sectionElement.current?.querySelector<HTMLElement>('.today-section__action');
      const fallback = action?.matches(':disabled') ? sectionElement.current?.querySelector<HTMLElement>('h2') : action;
      fallback?.focus({ preventScroll: true });
    }
  }, [snapshotState]);
  const launch = (input: Parameters<FeatureProps['onLaunch']>[0]) => {
    setLaunching(true); setLaunchFailure(undefined);
    onLaunch(input).catch((error: unknown) => { setLaunchFailure(errorMessage(error)); }).finally(() => { setLaunching(false); });
  };
  const work = snapshot && id === 'work' && profile.organisationId ? continuedWork(snapshot, profile.organisationId) : [];
  const itemCount = snapshot ? (id === 'work' ? work.length : snapshot.items.length) : undefined;
  return <section ref={sectionElement} className={`today-section today-section--${id}`} aria-labelledby={`today-${id}`} aria-busy={loading}>
    <header className="section-heading"><div><div className="today-section__title"><h2 id={`today-${id}`} tabIndex={-1}>{labels[id][0]}</h2>{itemCount !== undefined && itemCount > 0 ? <span className="today-section__count" aria-label={`${String(itemCount)} ${itemCount === 1 ? 'item' : 'items'}`}>{itemCount}</span> : null}{id === 'attention' || id === 'work' ? <VisibilityBadge visibility={id === 'attention' ? 'shared' : 'private'} /> : null}</div><p className="muted">{id === 'attention' && itemCount !== undefined ? itemCount > 0 ? `${String(itemCount)} ${itemCount === 1 ? 'property' : 'properties'} ready for a look` : 'Everything is up to date' : labels[id][1]}</p></div>
      {id === 'attention' ? <GhostIconLink className="today-section__action" icon="add" label="Add property" href="#properties/new" onClick={event => { event.preventDefault(); onNavigate('#properties/new'); }} />
        : id === 'work' ? <GhostIconButton className="today-section__action" icon="chat" label="New chat" disabled={!profile.modelConfigured || launching} onClick={() => { launch({ intent: 'new' }); }} />
          : <GhostIconLink className="today-section__action" icon="right" label="View scheduled tasks" href="#scheduled" onClick={event => { event.preventDefault(); onNavigate('#scheduled'); }} />}
    </header>
    {launchFailure ? <p role="alert" className="error-panel">{launchFailure}</p> : null}
    {failure ? <p role="alert" className="error-panel">{failure}{snapshot ? ` Showing the last update. ${displayTime(snapshot.updatedAt)}` : ''} <button type="button" className="text-button" disabled={loading} onClick={() => { setLoadingState({ scope, value: true }); setRefresh(value => value + 1); }}>Try again</button></p> : null}
    {id === 'attention' && snapshot?.attentionIncomplete ? <p role="status" className="error-panel">This is a partial preview covering {snapshot.attentionScanned} properties. Higher-priority work may exist elsewhere in the catalogue. <a href="#properties" onClick={event => { event.preventDefault(); onNavigate('#properties'); }}>Review all properties</a>.</p> : null}
    {id === 'work' && snapshot?.propertyDraftsUnavailable ? <p role="status" className="error-panel">Property drafts are temporarily unavailable. Your other private work is still shown.</p> : null}
    {!snapshot && loading ? <div className="today-loading" role="status"><span className="visually-hidden">Loading {labels[id][0].toLowerCase()}…</span><div aria-hidden="true"><span /><span /><span /></div></div> : null}
    {snapshot && !(id === 'attention' && snapshot.attentionIncomplete)
      && (id === 'work' ? work.length === 0 : snapshot.items.length === 0) ? <p className="today-empty">{labels[id][2]}</p> : null}
    <ul className="work-list">{id === 'work' ? (expanded ? work : work.slice(0, 3)).map(item => <li key={item.id}>
      {item.href ? <a href={item.href} onClick={event => { event.preventDefault(); if (item.href) onNavigate(item.href); }}><strong>{item.title}</strong><span>Draft · {displayRecentTime(item.updatedAt)}</span></a>
        : <button type="button" className="text-button row-button" disabled={!profile.modelConfigured || launching} onClick={() => { launch({ sessionId: item.id }); }}><strong>{item.title}</strong><span>{item.hasDraft ? 'Draft · ' : ''}{displayRecentTime(item.updatedAt)}</span></button>}
      {item.files?.length ? <div className="file-links">{item.files.map(file => <a key={file.id} href={`/api/files/${encodeURIComponent(file.id)}`} download>{file.filename}</a>)}</div> : null}
    </li>) : (expanded || !compact ? snapshot?.items : snapshot?.items.slice(0, 3))?.map(item => <li key={'propertyId' in item ? item.propertyId : item.id}>
      {'propertyId' in item ? <a href={attentionDestination(profile.organisationId ?? '', item.propertyId, item.stage)} onClick={event => { event.preventDefault(); onNavigate(attentionDestination(profile.organisationId ?? '', item.propertyId, item.stage)); }}><strong className="today-property-address" title={item.address}>{item.address.split(',').slice(0, 2).join(',')}</strong><span>{item.action}</span><span className="today-row-arrow" aria-hidden="true">→</span></a>
        : 'timezone' in item ? <><strong>{item.title}</strong><span>{item.running ? 'Delivery in progress' : item.scheduledAt && Date.parse(item.scheduledAt) < Date.parse(snapshot?.updatedAt ?? '') ? 'Waiting to deliver' : item.scheduledAt ? `Next: ${displayTime(item.scheduledAt, item.timezone)} (${item.timezone})` : 'Delivered to chat'}</span>
          {item.lastDelivery && item.scheduledAt ? <span>Last delivered {displayTime(item.lastDelivery.deliveredAt, item.timezone)}</span> : null}
          {item.lastDelivery?.targetSessionId ? <button type="button" className="text-button" disabled={!profile.modelConfigured || launching} onClick={() => { if (item.lastDelivery?.targetSessionId) launch({ sessionId: item.lastDelivery.targetSessionId }); }}>Open chat</button> : null}</> : null}
    </li>)}</ul>
    {compact && itemCount !== undefined && itemCount > 3 ? <button type="button" className="text-button today-show-more" aria-expanded={expanded} onClick={() => { setExpandedScope(expanded ? undefined : scope); }}>{expanded ? 'Show less' : `Show all ${String(itemCount)}`}</button> : null}
  </section>;
}

export function TodayPage(props: FeatureProps) {
  const panelActive = usePanelActive();
  const dashboard = useRef<HTMLDivElement>(null);
  const [refreshTokens, setRefreshTokens] = useState<Record<TodaySectionId, number>>({ attention: 0, work: 0, schedule: 0 });
  const lastRefreshAt = useRef(0);
  const refreshSections = useCallback(() => {
    setRefreshTokens(current => ({
      attention: current.attention + 1,
      work: current.work + 1,
      schedule: current.schedule + 1,
    }));
  }, []);
  useEffect(() => {
    if (!panelActive) return;
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      lastRefreshAt.current = Date.now();
      refreshSections();
    };
    const timer = setInterval(refresh, 30_000);
    return () => { clearInterval(timer); };
  }, [panelActive, refreshSections]);
  useEffect(() => {
    lastRefreshAt.current = Date.now();
  }, []);
  useEffect(() => {
    if (panelActive && Date.now() - lastRefreshAt.current >= 30_000) {
      lastRefreshAt.current = Date.now();
      refreshSections();
    }
  }, [panelActive, refreshSections]);
  const organisation = props.profile.organisations.find(item => item.id === props.profile.organisationId);
  const now = new Date();
  const date = new Intl.DateTimeFormat('en-IE', { weekday: 'long', day: 'numeric', month: 'long' }).format(now);

  const firstName = props.profile.user.name?.trim().split(/\s+/)[0];
  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  return <div ref={dashboard} className="today-dashboard"><header className="today-welcome"><div><p className="today-welcome__date">{date}{organisation?.name ? ` · ${organisation.name}` : ''}</p><h1>Today</h1><p>{greeting}{firstName ? `, ${firstName}` : ''}. Here’s what’s happening in your workspace.</p></div><a href="#properties" onClick={event => { event.preventDefault(); props.onNavigate('#properties'); }}>Explore properties <span aria-hidden="true">→</span></a></header>
    <div className="today-grid">
      <div className="today-secondary">
        <Section {...props} id="attention" refreshToken={refreshTokens.attention} />
        {props.profile.crmScope === "full" ? <TenancyAttention {...props} refreshToken={refreshTokens.attention} /> : null}
      </div>
      <div className="today-secondary"><TodoSummary {...props} /><Section {...props} id="schedule" refreshToken={refreshTokens.schedule} /><Section {...props} id="work" refreshToken={refreshTokens.work} /></div>
    </div>
  </div>;
}

export function ScheduleSummary(props: FeatureProps) { return <Section {...props} id="schedule" compact={false} />; }
