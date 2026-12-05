import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { OfficeRequestError } from '../adapters/office-client.js';
import { useOfficeClient } from '../adapters/use-office-client.js';
import { accountHost } from '../adapters/account-host.js';
import { installAppearance } from '../adapters/appearance.js';
import { readOfficeProfileBootstrap } from '../adapters/profile-bootstrap.js';
import { clearLocalDrafts, clearNativeComposerDrafts } from '../adapters/private-drafts.js';
import { clearEstateVoiceLocal } from '../adapters/voice-storage.js';
import { isOfficeProfile, type AuthenticatedOfficeProfile, type OfficeProfile } from '../contracts/account.js';
import type { FeatureProps, WorkspaceLaunch } from '../contracts/application.js';
import { conversationHandoff, destinationOrganisation, resolveAccountLocation, type AccountSection } from '../navigation.js';
import { PageHeader } from '../shared/PageHeader.js';
import { TodayPage } from '../features/today/TodayPage.js';
import { TodoCaptureDialog, type TodoCaptureInput } from '../features/todo-capture/TodoCaptureDialog.js';
import { createTodoClient, isTodoTask, type TodoTask } from '../adapters/todo-client.js';
import { resolveTodoMarketingSources } from '../adapters/todo-property-context.js';
import { notifyTodoChanged } from '../adapters/todo-invalidation.js';
import { clearTodoLaunchReceipts, createTodoLaunchReceipts, requireSettledSourceReads, reserveTodoLaunch, todoConversationPrompt, todoPromptFingerprint, TodoLaunchReviewRequired } from '../adapters/todo-launch-receipts.js';
import { clearTodoCreateRecoveries, type TodoCreateIdentity } from '../adapters/todo-create-recovery.js';
import { WorkPage } from '../features/work/WorkPage.js';
import { errorMessage } from '../shared/Status.js';
import { DocumentPreviewProvider } from '../shared/DocumentPreviewPanel.js';
import { officeTimingNow, recordOfficePerformance } from '../adapters/performance-timing.js';
import { loadScreen } from '../shared/load-screen.js';

function timedFeature<P extends object>(section: AccountSection, load: () => Promise<ComponentType<P>>, timingSection: string = section) {
  return loadScreen(async () => {
    const startedAt = officeTimingNow();
    try {
      const component = await load();
      recordOfficePerformance('feature-module', startedAt, { section: timingSection, outcome: 'success' });
      return component;
    } catch (error) {
      recordOfficePerformance('feature-module', startedAt, { section: timingSection, outcome: 'failure' });
      throw error;
    }
  }, () => <PageLoading section={section} />, (error, retry) => <section>
    <PageHeader title={sectionTitles[section]} />
    <p role="alert" className="error-panel">{errorMessage(error)}</p>
    <div className="actions">
      <button type="button" onClick={retry}>Try again</button>
      <button type="button" className="secondary" onClick={() => { window.location.reload(); }}>Reload page</button>
    </div>
  </section>);
}

const CalendarPage = timedFeature('calendar', async () => (await import('../features/calendar/index.js')).CalendarPage);
const TodoPage = timedFeature('todo', async () => (await import('../features/todo/index.js')).TodoPage);
const SettingsPage = timedFeature('settings', async () => (await import('../features/settings/index.js')).SettingsPage);
const PeoplePage = timedFeature('people', async () => (await import('../features/people/index.js')).PeoplePage);
const PurchasingMandates = timedFeature('people', async () => (await import('./PurchasingMandates.js')).PurchasingMandates, 'people-mandates');
const PropertiesPage = timedFeature('properties', async () => (await import('../features/properties/index.js')).PropertiesPage);
const WebsitePage = timedFeature('website', async () => (await import('../features/website/WebsitePage.js')).WebsitePage);
const MarketingPage = timedFeature('properties', async () => (await import('../features/marketing/MarketingPage.js')).MarketingPage, 'properties-marketing');
const GuidedPropertiesPage = timedFeature('properties', async () => (await import('../features/marketing/GuidedPropertiesPage.js')).GuidedPropertiesPage, 'properties-guided');
const AgencyBrandPage = timedFeature('agency-brand', async () => (await import('../features/marketing/AgencyBrandPage.js')).AgencyBrandPage);
const CreatePropertyPage = timedFeature('properties', async () => (await import('../features/marketing/CreatePropertyPage.js')).CreatePropertyPage, 'property-create');

type Host = ReturnType<typeof accountHost>;

function profileFailureRequiresSuspension(error: unknown): boolean {
  return error instanceof OfficeRequestError
    && ([401, 403].includes(error.status) || error.code === 'organisation_changed');
}

const sectionTitles: Record<AccountSection, string> = {
  calendar: 'Calendar', todo: 'To-Do', today: 'Today', work: 'Your work', properties: 'Properties', people: 'People',
  email: 'Email', scheduled: 'Scheduled tasks', settings: 'Settings', 'agency-brand': 'Agency brand', website: 'Website',
};

function PageLoading({ section }: { readonly section: AccountSection }) {
  return <section aria-busy="true" data-office-screen-loading><PageHeader title={sectionTitles[section]} />
    <p role="status">Loading…</p>
  </section>;
}

function NativeDestination({ intent, onLaunch }: FeatureProps & { readonly intent: 'email' | 'schedule' }) {
  const opened = useRef(false);
  const [failure, setFailure] = useState<string>();
  const open = useCallback(() => {
    if (opened.current) return;
    opened.current = true;
    setFailure(undefined);
    onLaunch({ intent }).catch((error: unknown) => {
      opened.current = false;
      setFailure(errorMessage(error));
    });
  }, [intent, onLaunch]);
  useEffect(() => {
    if (opened.current) return;
    let active = true;
    queueMicrotask(() => {
      if (!active || opened.current) return;
      open();
    });
    return () => { active = false; };
  }, [open]);
  return <PageHeader title={intent === 'email' ? 'Email' : 'Scheduled tasks'}>
    {failure ? <><p role="alert">{failure}</p><button type="button" onClick={open}>Try again</button></>
      : <p role="status">Opening {intent === 'email' ? 'email' : 'scheduled tasks'}…</p>}
  </PageHeader>;
}

function SignedInApp({ profile, host, reloadProfile, signOut, signingOut }: {
  readonly profile: AuthenticatedOfficeProfile; readonly host: Host;
  readonly reloadProfile: () => Promise<void>; readonly signOut: () => void; readonly signingOut: boolean;
}) {
  const workspaceId = new URLSearchParams(window.location.search).get('workspace') || undefined;
  const todoCreateIdentity: TodoCreateIdentity | undefined = profile.organisationId && workspaceId
    ? { userId: profile.user.id, organisationId: profile.organisationId, workspaceId } : undefined;
  const location = useLocation(), navigate = useNavigate();
  const [failure, setFailure] = useState<string>();
  const [todoCapture, setTodoCapture] = useState<{ input: TodoCaptureInput; scope: string }>();
  const [todoPrepare, setTodoPrepare] = useState<{ taskId: string; requestId: string }>();
  const todoConversations = useMemo(() => createTodoLaunchReceipts(profile.user.id, profile.organisationId), [profile.user.id, profile.organisationId]);
  const unauthorized = useCallback(() => { reloadProfile().catch((error: unknown) => { setFailure(errorMessage(error)); }); }, [reloadProfile]);
  const client = useOfficeClient(profile.organisationId ?? undefined, unauthorized);
  const activeOrganisation = profile.organisations.find(item => item.id === profile.organisationId);
  const access = { agencyExperience: profile.agencyExperience === true, peopleEnabled: profile.crmPeopleEnabled === true || profile.crmScope === 'full', ...(profile.crmScope === undefined ? {} : { crmScope: profile.crmScope }), estateEnabled: profile.estateAgents?.enabled === true, settingsElevated: activeOrganisation?.role === 'owner' || activeOrganisation?.role === 'admin' };
  const route = resolveAccountLocation(`#${location.pathname.replace(/^\//u, '')}`, access);
  useEffect(() => route.section === 'todo' ? host.onTodoPrepare((taskId, requestId) => { setTodoPrepare({ taskId, requestId }); }) : undefined, [host, route.section]);
  const consumeTodoPrepare = useCallback(() => { setTodoPrepare(undefined); }, []);
  const previousSection = useRef<AccountSection | undefined>(undefined);
  const firstContentRecorded = useRef(false);
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = main.current;
    if (!element || firstContentRecorded.current || route.redirected) return;
    let frame = 0;
    const queueReady = () => {
      if (frame || element.querySelector('[data-office-screen-loading]')) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (element.querySelector('[data-office-screen-loading]')) return;
        firstContentRecorded.current = true;
        observer.disconnect();
        recordOfficePerformance('shell-ready', 0, { section: route.section, outcome: 'success' });
      });
    };
    const observer = new MutationObserver(queueReady);
    observer.observe(element, { childList: true, subtree: true });
    queueReady();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [route.redirected, route.section]);
  useEffect(() => {
    if (route.redirected) { Promise.resolve(navigate(route.hash.replace(/^#/u, '/'), { replace: true })).catch((error: unknown) => { setFailure(errorMessage(error)); }); return; }
    host.navigateSection(route.section, route.hash, previousSection.current !== undefined && previousSection.current !== route.section);
    previousSection.current = route.section;
  }, [host, navigate, route.hash, route.redirected, route.section]);
  const onNavigate = useCallback((hash: string) => {
    if (hash === route.hash) return;
    const destination = resolveAccountLocation(hash, {
      agencyExperience: profile.agencyExperience === true,
      peopleEnabled: profile.crmPeopleEnabled === true || profile.crmScope === 'full',
      ...(profile.crmScope === undefined ? {} : { crmScope: profile.crmScope }),
      estateEnabled: profile.estateAgents?.enabled === true,
      settingsElevated: activeOrganisation?.role === 'owner' || activeOrganisation?.role === 'admin',
    });
    if (destination.section !== route.section) {
      // The shell owns the destination tab. Preserve this tab's view and input.
      host.navigateSection(destination.section, destination.hash, true);
      return;
    }
    Promise.resolve(navigate(hash.replace(/^#\/?/u, '/'))).then(() => { document.querySelector<HTMLElement>('#main')?.focus(); }).catch((error: unknown) => { setFailure(errorMessage(error)); });
  }, [activeOrganisation?.role, host, navigate, profile, route.hash, route.section]);
  const onLaunch = useCallback(async (input: WorkspaceLaunch) => { await host.launch(client, input); }, [client, host]);
  const onLinkChat = useCallback(async (context: { readonly propertyId: string; readonly instructionId?: string }) => {
    if (!host.linkChat(context.propertyId, context.instructionId)) await host.launch(client, { intent: 'property', ...context });
  }, [client, host]);
  const onProfileChange = useCallback(async () => { await reloadProfile(); host.profileChanged(); }, [host, reloadProfile]);
  const checkTodoConversationRetry = useCallback((taskId: string) => {
    const receipt = todoConversations.get(taskId);
    return receipt ? { sessionId: receipt.sessionId, attempted: receipt.linkAttempted === true, ...(receipt.propertyId ? { propertyId: receipt.propertyId } : {}) } : undefined;
  }, [todoConversations]);
  const discardTodoConversationRetry = useCallback((taskId: string) => {
    const identity = todoConversations.recoveryIdentity(taskId);
    if (identity) host.abandonTodoConversation(identity.requestId, identity.sessionId);
    todoConversations.remove(taskId);
  }, [host, todoConversations]);
  const onStartTodoConversation = useCallback(async (task: TodoTask, propertyId?: string) => {
    // Expired or corrupt receipts must never be silently replaced by a new
    // session. Only the user's explicit review action may discard one.
    todoConversations.get(task.id);
    const retire = (rollbackConfirmed = false) => {
      const receipt = todoConversations.get(task.id);
      if (receipt?.linkAttempted && !rollbackConfirmed) throw new TodoLaunchReviewRequired(receipt.sessionId, 'changed');
      if (receipt) host.abandonTodoConversation(receipt.requestId, receipt.sessionId);
      todoConversations.remove(task.id);
    };
    const todo = createTodoClient(client);
    const resolvedMarketing = await resolveTodoMarketingSources(task, todo, client);
    const sourceResults = await Promise.allSettled(task.sources.map((_, index) => todo.source(task, index)));
    requireSettledSourceReads(sourceResults);
    const stale = sourceResults.find(result => result.status === 'rejected' && result.reason instanceof OfficeRequestError && result.reason.status === 409);
    if (stale?.status === 'rejected') { retire(); throw stale.reason as unknown; }
    const sources = sourceResults.flatMap((result, index) => result.status === 'fulfilled' ? [resolvedMarketing.get(index) ?? result.value] : []);
    const unavailable = sourceResults.length - sources.length;
    const propertyAllowed = !propertyId || sources.some(source => source.type === 'property' && source.id === propertyId
      || ['crm_task', 'enquiry', 'marketing'].includes(source.type) && source['parentId'] === propertyId
      || source.type === 'file' && source['parentId'] === `crm:${propertyId}`);
    if (!propertyAllowed) { retire(); throw new Error('The selected property is unavailable or you no longer have access.'); }
    const prompt = todoConversationPrompt(task, sources, unavailable);
    const pending = reserveTodoLaunch(todoConversations, task.id, task.revision, await todoPromptFingerprint(prompt), propertyId,
      receipt => { host.abandonTodoConversation(receipt.requestId, receipt.sessionId); });
    const confirmedMarketing = await resolveTodoMarketingSources(task, todo, client);
    const confirmed = await Promise.allSettled(task.sources.map((_, index) => todo.source(task, index)));
    requireSettledSourceReads(confirmed);
    const confirmedSources = confirmed.flatMap((result, index) => result.status === 'fulfilled' ? [confirmedMarketing.get(index) ?? result.value] : []);
    const confirmedPrompt = todoConversationPrompt(task, confirmedSources, confirmed.length - confirmedSources.length);
    if (confirmedPrompt !== prompt || confirmed.some(result => result.status === 'rejected' && result.reason instanceof OfficeRequestError && result.reason.status === 409)) {
      retire();
      throw new OfficeRequestError('Linked items changed. Refresh and try again.', 409, 'revision_conflict');
    }
    let reservationState: unknown;
    try {
      const reservation = await client.request<{ state?: unknown }>(`/api/todo/tasks/${encodeURIComponent(task.id)}/conversations/reserve`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: pending.requestId, sessionId: pending.sessionId, expectedRevision: pending.expectedRevision }),
      });
      reservationState = reservation.state;
    } catch (error) {
      if (error instanceof OfficeRequestError && (error.code === 'request_expired' || error.code === 'request_conflict')) {
        if (pending.linkAttempted) throw new TodoLaunchReviewRequired(pending.sessionId, 'uncertain');
        retire(true);
      }
      throw error;
    }
    const cancelReservation = async () => {
      await client.request(`/api/todo/tasks/${encodeURIComponent(task.id)}/conversations/reserve/cancel`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: pending.requestId, sessionId: pending.sessionId, expectedRevision: pending.expectedRevision }),
      });
    };
    try { await host.prepareTodoConversation({ requestId: pending.requestId, sessionId: pending.sessionId }); }
    catch (error) {
      await cancelReservation().catch(() => undefined);
      host.abandonTodoConversation(pending.requestId, pending.sessionId);
      throw error;
    }
    const validatePrompt = async (candidate: TodoTask, expectedRevision: number) => {
      if (candidate.revision !== expectedRevision) throw new OfficeRequestError('The task changed. Refresh and try again.', 409, 'revision_conflict');
      const marketing = await resolveTodoMarketingSources(candidate, todo, client);
      const checks = await Promise.allSettled(candidate.sources.map((_, index) => todo.source(candidate, index)));
      requireSettledSourceReads(checks);
      const valid = checks.flatMap((result, index) => result.status === 'fulfilled' ? [marketing.get(index) ?? result.value] : []);
      if (todoConversationPrompt(candidate, valid, checks.length - valid.length) !== prompt
        || checks.some(result => result.status === 'rejected' && result.reason instanceof OfficeRequestError && result.reason.status === 409)
        || (await todo.get(candidate.id)).revision !== expectedRevision) {
        throw new OfficeRequestError('Linked items changed. Refresh and try again.', 409, 'revision_conflict');
      }
    };
    // The reservation authorises an attempt, not a task link. Recheck the
    // owner and every source immediately before materialising user work.
    try {
      const beforeCommit = await todo.get(task.id);
      await validatePrompt(beforeCommit, reservationState === 'linked' ? beforeCommit.revision : pending.expectedRevision);
    }
    catch (error) {
      await cancelReservation().catch(() => undefined);
      host.abandonTodoConversation(pending.requestId, pending.sessionId);
      throw error;
    }
    // Persist the crash boundary before native commit dispatch. The process
    // can disappear after the Host writes the draft but before it replies.
    todoConversations.put(task.id, { ...pending, linkAttempted: true });
    try {
      await host.commitTodoConversation({ requestId: pending.requestId, sessionId: pending.sessionId, ...(pending.propertyId ? { propertyId: pending.propertyId } : {}), prompt });
    } catch (error) {
      // These DOM failures are emitted only when the bridge knows durable
      // creation did not begin. Every other failure may have committed.
      if (!(error instanceof DOMException) || !['AbortError', 'OperationError'].includes(error.name)) {
        todoConversations.put(task.id, { ...pending, linkAttempted: true });
        throw new TodoLaunchReviewRequired(pending.sessionId, 'uncertain');
      }
      await cancelReservation().catch(() => undefined);
      host.abandonTodoConversation(pending.requestId, pending.sessionId);
      todoConversations.put(task.id, { ...pending, linkAttempted: false });
      throw error;
    }
    // The exact Session and draft now belong to the user. Preserve their
    // recovery receipt across every final-link or post-link failure.
    let linked: TodoTask;
    try {
      const value = await client.request<{ task?: unknown }>(`/api/todo/tasks/${encodeURIComponent(task.id)}/conversations`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: pending.requestId, sessionId: pending.sessionId, expectedRevision: pending.expectedRevision }),
      });
      if (!isTodoTask(value.task)) throw new Error('The linked task could not be verified.');
      linked = value.task;
    } catch { throw new TodoLaunchReviewRequired(pending.sessionId, 'uncertain'); }
    try { await validatePrompt(linked, linked.revision); }
    catch (error) {
      if (error instanceof OfficeRequestError && [403, 404, 409].includes(error.status)) throw new TodoLaunchReviewRequired(pending.sessionId, 'changed');
      throw error;
    }
    notifyTodoChanged();
    await host.openTodoConversation(pending.requestId, pending.sessionId);
    todoConversations.remove(task.id);
  }, [client, host, todoConversations]);
  const captureScope = JSON.stringify([profile.user.id, profile.organisationId]);
  const props: FeatureProps = { client, profile, ...(workspaceId ? { workspaceId } : {}), hash: route.hash, onNavigate, onLaunch, onLinkChat, onProfileChange, onOpenTodoEmail: (id, parentId) => { host.openTodoEmail(id, parentId); }, onOpenTodoMessage: (sequence, sessionId, signal) => host.openTodoMessage(sequence, sessionId, signal), onAddTodo: input => { setTodoCapture({ input, scope: captureScope }); } };
  const organisation = profile.organisations.find(item => item.id === profile.organisationId);
  const selectOrganisation = (id: string) => {
    setFailure(undefined);
    client.request('/api/organisation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organisationId: id }) })
      .then(reloadProfile).catch((error: unknown) => { setFailure(errorMessage(error)); });
  };
  const page = () => {
    if (!organisation) return <><header className="page-heading"><h1>{profile.organisations.length ? 'Choose an organisation' : 'An invitation is required'}</h1></header>
      {profile.organisations.length ? <ul className="work-list">{profile.organisations.map(item => <li key={item.id}><button type="button" onClick={() => { selectOrganisation(item.id); }}>{item.name}</button></li>)}</ul> : <p>Open the invitation from your organisation to join its workspace.</p>}</>;
    switch (route.section) {
      case 'calendar': return <CalendarPage {...props} />;
      case 'todo': return <TodoPage {...props} onStartConversation={onStartTodoConversation} onCheckConversationRetry={checkTodoConversationRetry} onDiscardConversationRetry={discardTodoConversationRetry} {...(todoPrepare ? { prepareTask: todoPrepare } : {})} onPrepareConsumed={consumeTodoPrepare} />;
      case 'today': return <TodayPage {...props} />;
      case 'work': return <WorkPage {...props} filesOnly={route.hash === '#work/files'} />;
      case 'settings': return <SettingsPage {...props} onSignOut={signOut} signingOut={signingOut} />;
      case 'people': return <PeoplePage {...props} renderPurchasingMandates={(record, administrator) => <PurchasingMandates
        officeClient={client} organisationId={organisation.id} record={record} administrator={administrator} />} />;
      case 'website': return <WebsitePage {...props} />;
      case 'agency-brand': return <AgencyBrandPage {...props} />;
      case 'properties': return profile.crmScope
        ? <PropertiesPage {...props} renderCreateProperty={() => <CreatePropertyPage {...props} />} />
        : route.hash === '#properties/new'
          ? <CreatePropertyPage {...props} />
          : route.hash === '#properties'
            ? <GuidedPropertiesPage {...props} />
            : <MarketingPage {...props} />;
      case 'email': return <NativeDestination key="email" {...props} intent="email" />;
      case 'scheduled': return <NativeDestination key="schedule" {...props} intent="schedule" />;
    }
  };
  return <DocumentPreviewProvider key={`${profile.user.id}:${profile.organisationId ?? ''}`} client={client} scopeKey={`${profile.user.id}:${profile.organisationId ?? ''}`} {...(props.onAddTodo ? { onAddTodo: props.onAddTodo } : {})}><div className="embedded-account">
    <a className="skip-link" href="#main" onClick={event => { event.preventDefault(); document.querySelector<HTMLElement>('#main')?.focus(); }}>Skip to content</a>
    <main ref={main} id="main" className={route.section === 'calendar' ? 'calendar-main' : undefined} tabIndex={-1} aria-busy={signingOut}>{failure ? <p role="alert" className="error-panel">{failure}</p> : null}{page()}</main>
    {todoCapture?.scope === captureScope && todoCreateIdentity ? <TodoCaptureDialog key={JSON.stringify(todoCapture.input)} input={todoCapture.input} identity={todoCreateIdentity} client={client} onClose={() => { setTodoCapture(undefined); }} onReview={() => { setTodoCapture(undefined); onNavigate('#todo'); }} onSaved={() => { setTodoCapture(undefined); notifyTodoChanged(); }} /> : null}
  </div></DocumentPreviewProvider>;
}

function WorkspaceEntry({ profile, host, reloadProfile }: {
  readonly profile: AuthenticatedOfficeProfile; readonly host: Host; readonly reloadProfile: () => Promise<void>;
}) {
  const location = useLocation(), navigate = useNavigate();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const unauthorised = useCallback(() => { reloadProfile().catch((error: unknown) => { setFailure(errorMessage(error)); }); }, [reloadProfile]);
  const client = useOfficeClient(profile.organisationId ?? undefined, unauthorised);
  const activeOrganisation = profile.organisations.find(item => item.id === profile.organisationId);
  const access = {
    agencyExperience: profile.agencyExperience === true,
    peopleEnabled: profile.crmPeopleEnabled === true || profile.crmScope === 'full',
    ...(profile.crmScope === undefined ? {} : { crmScope: profile.crmScope }),
    estateEnabled: profile.estateAgents?.enabled === true,
    settingsElevated: activeOrganisation?.role === 'owner' || activeOrganisation?.role === 'admin',
  };
  const route = resolveAccountLocation(`#${location.pathname.replace(/^\//u, '')}`, access);
  const handoff = useMemo(() => conversationHandoff(route.hash), [route.hash]);
  const handoffScopeFailure = handoff && handoff.organisationId !== profile.organisationId
    ? 'This conversation belongs to another organisation. Sign in to that organisation and open the link again.'
    : undefined;
  const entryKey = `${profile.user.id}:${profile.organisationId ?? ''}:${route.section}:${route.hash}:${String(attempt)}`;
  const started = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (route.redirected) {
      Promise.resolve(navigate(route.hash.replace(/^#/u, '/'), { replace: true })).catch((error: unknown) => { setFailure(errorMessage(error)); });
      return;
    }
    if (!profile.organisationId || started.current === entryKey) return;
    if (handoffScopeFailure) return;
    let active = true;
    let controller: AbortController | undefined;
    queueMicrotask(() => {
      if (!active || started.current === entryKey) return;
      started.current = entryKey;
      setFailure(undefined);
      controller = new AbortController();
      const opening = handoff
        ? host.launch(client, { sessionId: handoff.sessionId }, controller.signal, true)
        : host.enterWorkspace(client, { intent: 'account', section: route.section, destination: route.hash }, controller.signal);
      opening
        .catch((error: unknown) => {
          if (!controller?.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) {
            started.current = undefined;
            setFailure(errorMessage(error));
          }
        });
    });
    return () => { active = false; controller?.abort(); };
  }, [client, entryKey, handoff, handoffScopeFailure, host, navigate, profile.organisationId, route.hash, route.redirected, route.section]);

  return <main id="main" className="centred">
    <p className="eyebrow">DSH Office</p><h1>Opening your workspace</h1>
    {handoffScopeFailure || failure ? <p role="alert">{handoffScopeFailure ?? failure}</p> : <p role="status">Taking you to {route.section === 'scheduled' ? 'scheduled tasks' : route.section.replace('-', ' ')}…</p>}
    {failure && !handoffScopeFailure ? <button type="button" onClick={() => { setFailure(undefined); setAttempt(value => value + 1); }}>Try again</button> : null}
  </main>;
}

export function App() {
  const host = useMemo(() => accountHost(), []), client = useOfficeClient();
  const embeddedProfileBootstrap = useMemo(() => host.embedded ? readOfficeProfileBootstrap() : null, [host]);
  const [profile, setProfile] = useState<OfficeProfile | null>(embeddedProfileBootstrap), [failure, setFailure] = useState<string>(), [signingOut, setSigningOut] = useState(false), [selectingOrganisation, setSelectingOrganisation] = useState<string>();
  // The embedded profile was generated in the same authenticated /office-panel
  // response and is fenced to that document's user and organisation. Keep it for
  // the initial render instead of immediately repeating the complete /api/me read.
  // Explicit parent/profile-change refreshes below still revalidate it normally.
  const hasEmbeddedProfileBootstrap = embeddedProfileBootstrap !== null;
  const routeLocation = useLocation();
  // Embedded routes stay in the organisation already bound to this frame.
  // A record URL must not recreate its profile loader and account transport,
  // which would discard directory state and abort a warmed record request.
  const requestedOrganisation = host.embedded ? undefined : destinationOrganisation(routeLocation.pathname);
  const requestVersion = useRef(0);
  const profileRead = useRef<AbortController | undefined>(undefined);
  const organisationSelection = useRef<Promise<unknown> | undefined>(undefined);
  const lastUserId = useRef<string | undefined>(profile?.authenticated ? profile.user.id : undefined);
  const readProfile = useCallback(async () => {
    const version = ++requestVersion.current;
    profileRead.current?.abort();
    const controller = new AbortController();
    profileRead.current = controller;
    // An organisation POST may already have reached the server. Wait for it
    // before reading the session, even when its original route was abandoned.
    await organisationSelection.current?.catch(() => undefined);
    if (version !== requestVersion.current) return undefined;
    let value: unknown;
    try { value = await client.request<unknown>('/api/me', { signal: controller.signal }); }
    catch (error) { if (controller.signal.aborted) return undefined; throw error; }
    if (version !== requestVersion.current) return undefined;
    if (!isOfficeProfile(value)) throw new Error('The account response could not be read.');
    if (value.authenticated && !host.embedded) {
      const target = requestedOrganisation && value.organisations.some(item => item.id === requestedOrganisation)
        ? requestedOrganisation : !value.organisationId && value.organisations.length === 1 ? value.organisations[0]?.id : undefined;
      if (target && target !== value.organisationId) {
        const selection = client.request('/api/organisation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organisationId: target }) });
        organisationSelection.current = selection;
        try { await selection; } finally { if (organisationSelection.current === selection) organisationSelection.current = undefined; }
        if (version !== requestVersion.current) return undefined;
        try { value = await client.request<unknown>('/api/me', { signal: controller.signal }); }
        catch (error) { if (controller.signal.aborted) return undefined; throw error; }
        if (!isOfficeProfile(value)) throw new Error('The selected account response could not be read.');
      }
    }
    return { version, value };
  }, [client, host, requestedOrganisation]);
  const applyProfile = useCallback(({ version, value }: { readonly version: number; readonly value: OfficeProfile }) => {
    if (version !== requestVersion.current) return;
    const previousUserId = lastUserId.current;
    const identityChanged = value.authenticated && previousUserId !== undefined && previousUserId !== value.user.id;
    const wrongFrameIdentity = value.authenticated && host.expectedUserId !== undefined && host.expectedUserId !== value.user.id;
    if (host.embedded && (!value.authenticated || identityChanged || wrongFrameIdentity)) {
      setProfile({ authenticated: false }); clearNativeComposerDrafts();
      if (previousUserId) { clearTodoLaunchReceipts(previousUserId); clearTodoCreateRecoveries(previousUserId); }
      Promise.allSettled([...(previousUserId ? [clearLocalDrafts({ userId: previousUserId }), clearEstateVoiceLocal(undefined, previousUserId)] : []), host.clearParent()]).then(() => { host.redirect('/account'); }).catch(() => { host.redirect('/account'); });
      return;
    }
    if (value.authenticated && host.requestedOrganisation && host.requestedOrganisation !== value.organisationId) { host.redirect('/account#settings'); return; }
    lastUserId.current = value.authenticated ? value.user.id : undefined;
    if (previousUserId && (!value.authenticated || identityChanged)) {
      clearNativeComposerDrafts();
      clearTodoLaunchReceipts(previousUserId);
      clearTodoCreateRecoveries(previousUserId);
      Promise.allSettled([clearLocalDrafts({ userId: previousUserId }), clearEstateVoiceLocal(undefined, previousUserId)]).catch(() => undefined);
    }
    setProfile(current => current && JSON.stringify(current) === JSON.stringify(value) ? current : value); setFailure(undefined);
  }, [host]);
  const handleProfileReadFailure = useCallback((error: unknown) => {
    setFailure(errorMessage(error));
    if (profileFailureRequiresSuspension(error)) setProfile(current => current?.authenticated ? null : current);
  }, []);
  const reloadProfile = useCallback(async () => {
    try { const result = await readProfile(); if (result) applyProfile(result); }
    catch (error) { handleProfileReadFailure(error); throw error; }
  }, [applyProfile, handleProfileReadFailure, readProfile]);
  const selectOrganisation = useCallback(async (organisationId: string) => {
    if (selectingOrganisation) return;
    setSelectingOrganisation(organisationId); setFailure(undefined);
    const selection = client.request('/api/organisation', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organisationId }),
    });
    organisationSelection.current = selection;
    try {
      await selection;
      await reloadProfile();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      if (organisationSelection.current === selection) organisationSelection.current = undefined;
      setSelectingOrganisation(undefined);
    }
  }, [client, reloadProfile, selectingOrganisation]);
  useEffect(() => {
    if (hasEmbeddedProfileBootstrap) return undefined;
    let active = true;
    readProfile().then(value => { if (active && value) applyProfile(value); }).catch((error: unknown) => { if (active) handleProfileReadFailure(error); });
    return () => { active = false; profileRead.current?.abort(); };
  }, [readProfile, applyProfile, handleProfileReadFailure, hasEmbeddedProfileBootstrap]);
  useEffect(() => {
    if (!host.embedded) {
      const refresh = () => { if (!signingOut && document.visibilityState === 'visible') reloadProfile().catch((error: unknown) => { setFailure(errorMessage(error)); }); };
      window.addEventListener('focus', refresh);
      document.addEventListener('visibilitychange', refresh);
      const timer = setInterval(refresh, 30_000);
      return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); clearInterval(timer); };
    }
    return host.onProfileRefresh(() => {
      if (!signingOut) reloadProfile().catch((error: unknown) => { setFailure(errorMessage(error)); });
    });
  }, [host, reloadProfile, signingOut]);
  useEffect(() => { if (profile?.authenticated) installAppearance().setPreference(profile.theme?.appearance ?? 'system'); }, [profile]);
  const signOut = useCallback(() => {
    if (signingOut) return;
    setSigningOut(true); setFailure(undefined);
    const userId = profile?.authenticated ? profile.user.id : undefined;
    client.request<{ url?: string }>('/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(async result => {
      requestVersion.current += 1; client.cancelPending(); setProfile({ authenticated: false }); clearNativeComposerDrafts();
      if (userId) { clearTodoLaunchReceipts(userId); clearTodoCreateRecoveries(userId); }
      await Promise.allSettled([...(userId ? [clearLocalDrafts({ userId }), clearEstateVoiceLocal(undefined, userId)] : []), host.clearParent()]);
      host.redirect(typeof result.url === 'string' ? result.url : '/account');
    }).catch((error: unknown) => { setFailure(errorMessage(error)); setSigningOut(false); });
  }, [client, host, profile, signingOut]);
  useEffect(() => {
    if (!profile?.authenticated || !profile.user.id) return undefined;
    return host.onSignOutRequest(signOut);
  }, [host, profile, signOut]);
  if (!profile) {
    if (host.embedded && !failure) {
      const section = routeLocation.pathname.split('/').filter(Boolean)[0];
      const headings: Readonly<Record<string, string>> = { calendar: 'Calendar', today: 'Today', properties: 'Properties', people: 'People', settings: 'Settings', 'agency-brand': 'Agency brand', work: 'Work' };
      return <div className="embedded-account"><main id="main" aria-busy="true">
        {section && headings[section] ? <header className="page-heading"><h1>{headings[section]}</h1></header> : null}
        <p className="visually-hidden" role="status">Loading your account…</p>
        <div className="account-loading" aria-hidden="true"><div /><div /><div /></div>
      </main></div>;
    }
    return <main id="main" className="centred"><h1>{failure ? 'Unable to open DSH Office' : 'Opening DSH Office'}</h1>{failure ? <p role="alert">{failure} <button type="button" onClick={() => { reloadProfile().catch((error: unknown) => { setFailure(errorMessage(error)); }); }}>Try again</button></p> : <p role="status">Loading your account…</p>}</main>;
  }
  if (!profile.authenticated || host.invitation) {
    const messages: Readonly<Record<string, string>> = { expired: 'Your Google sign-in attempt expired. Try again below.', cancelled: 'Google sign-in was cancelled.', invitation: 'Use the email address on your invitation.', retry: 'Google sign-in could not be completed. Try again.' };
    return <main id="main" className="centred"><p className="eyebrow">DSH Office</p><h1>Your private workspace</h1>{failure ? <p role="alert">{failure}</p> : null}{host.signInStatus && messages[host.signInStatus] ? <p role="status">{messages[host.signInStatus]}</p> : null}
      {profile.loginConfigured !== false ? <><a className="button google-sign-in" href={host.signInHref(location.hash)} target={host.embedded ? '_top' : undefined}><img src="/images/google-g.svg" alt="" />Continue with Google</a><p>{host.invitation ? 'Sign in with the email address on your invitation.' : 'An invitation from your organisation is required.'}</p></> : <><h2>This workspace is being prepared.</h2><p>Sign-in will be available once account setup is complete.</p></>}
    </main>;
  }
  if (!host.embedded && requestedOrganisation && profile.organisationId !== requestedOrganisation && profile.organisations.some(item => item.id === requestedOrganisation)) {
    return <main id="main"><h1>Opening organisation</h1>{failure ? <p role="alert">{failure}</p> : <p role="status">Checking access to your saved link…</p>}</main>;
  }
  if (!host.embedded && !profile.organisationId) {
    return <main id="main" className="centred"><p className="eyebrow">DSH Office</p><h1>{profile.organisations.length ? 'Choose an organisation' : 'An invitation is required'}</h1>
      {failure ? <p role="alert">{failure}</p> : null}
      {profile.organisations.length ? <ul className="work-list">{profile.organisations.map(item => <li key={item.id}><button type="button" disabled={Boolean(selectingOrganisation)} onClick={() => { selectOrganisation(item.id).catch((error: unknown) => { setFailure(errorMessage(error)); }); }}>{selectingOrganisation === item.id ? 'Opening…' : item.name}</button></li>)}</ul> : <p>Open the invitation from your organisation to join its workspace.</p>}
      <button type="button" className="text-button" disabled={signingOut} onClick={signOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button>
    </main>;
  }
  if (!host.embedded) return <WorkspaceEntry key={`${profile.user.id}:${profile.organisationId ?? ''}`} profile={profile} host={host} reloadProfile={reloadProfile} />;
  return <SignedInApp key={`${profile.user.id}:${profile.organisationId ?? ''}`} profile={profile} host={host} reloadProfile={reloadProfile} signOut={signOut} signingOut={signingOut} />;
}
