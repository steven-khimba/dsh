// Navigation glyphs adapted from Lucide (ISC): /office-assets/lucide-license.txt
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { loadAgencyEmailAddresses, type AgencyEmailAddress } from './adapters/agency-email-client.js';
import { EmailPage } from './features/email/EmailPage.js';
import { installWorkspaceStyle } from './adapters/workspace-style.js';
import type { OfficeWorkspaceContext, WorkspaceProfileSource } from './contracts/workspace-host.js';
import { DialogActivityProvider } from './shared/Dialog.js';
import { DocumentPreviewProvider } from './shared/DocumentPreviewPanel.js';
import type { DocumentPreviewChat } from './shared/document-preview.js';
import { createOfficeClient } from './adapters/office-client.js';
import { notifyTodoChanged } from './adapters/todo-invalidation.js';
import { TodoCaptureDialog, type TodoCaptureInput } from './features/todo-capture/TodoCaptureDialog.js';
import type { TodoCreateIdentity } from './adapters/todo-create-recovery.js';

const EMAIL_PANEL_ID = 'dsh-email.workbench';
const SHARED_EMAIL_PANEL_PREFIX = 'dsh-email.shared.';

interface EmailDirectorySnapshot {
  readonly organisationId?: string;
  readonly addresses: readonly AgencyEmailAddress[];
  readonly loading: boolean;
  readonly error: string;
}

export function createEmailDirectory(source: WorkspaceProfileSource) {
  const initialOrganisationId = source.getSnapshot()?.organisationId;
  let snapshot: EmailDirectorySnapshot = {
    ...(initialOrganisationId ? { organisationId: initialOrganisationId } : {}),
    addresses: [], loading: Boolean(initialOrganisationId), error: '',
  };
  let request: AbortController | undefined;
  let settledOrganisationId: string | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: EmailDirectorySnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const refresh = () => {
    const organisationId = source.getSnapshot()?.organisationId;
    request?.abort();
    if (!organisationId) {
      settledOrganisationId = undefined;
      publish({ addresses: [], loading: false, error: '' });
      return;
    }
    if (snapshot.organisationId !== organisationId) settledOrganisationId = undefined;
    const abort = new AbortController();
    request = abort;
    publish({ organisationId, addresses: snapshot.organisationId === organisationId ? snapshot.addresses : [], loading: settledOrganisationId !== organisationId, error: '' });
    loadAgencyEmailAddresses(organisationId, abort.signal).then(addresses => {
      if (!abort.signal.aborted) { settledOrganisationId = organisationId; publish({ organisationId, addresses, loading: false, error: '' }); }
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) { settledOrganisationId = undefined; publish({ organisationId, addresses: [], loading: false, error: reason instanceof Error ? reason.message : 'Agency email addresses could not be loaded.' }); }
    }).finally(() => { if (request === abort) request = undefined; });
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start: () => {
      const unsubscribe = source.subscribe(refresh);
      window.addEventListener('dsh-office:refresh-context', refresh);
      refresh();
      return () => { unsubscribe(); window.removeEventListener('dsh-office:refresh-context', refresh); request?.abort(); };
    },
  };
}

/** Called by the existing hosted-office plugin with its authenticated context source. */
export function mountOfficeViews(ctx: OfficeWorkspaceContext, source: WorkspaceProfileSource, css: string, capturePreviewChat?: () => DocumentPreviewChat | undefined): void {
  const directory = createEmailDirectory(source);
  let emailTarget: { id: string; parentId: string; organisationId: string; userId: string; workspaceId: string } | undefined;
  const emailTargetListeners = new Set<() => void>();
  const emailTargetSnapshot = () => emailTarget;
  const subscribeEmailTarget = (listener: () => void) => { emailTargetListeners.add(listener); return () => { emailTargetListeners.delete(listener); }; };
  ctx.effect(() => {
    const receive = (event: Event) => {
      const value = (event as CustomEvent<unknown>).detail;
      if (!value || typeof value !== 'object') return;
      const target = value as { id?: unknown; parentId?: unknown; organisationId?: unknown; userId?: unknown; workspaceId?: unknown };
      if (typeof target.id !== 'string' || !target.id || target.id.length > 1024 || typeof target.parentId !== 'string' || typeof target.organisationId !== 'string' || typeof target.userId !== 'string' || typeof target.workspaceId !== 'string') return;
      emailTarget = { id: target.id, parentId: target.parentId, organisationId: target.organisationId, userId: target.userId, workspaceId: target.workspaceId };
      for (const listener of emailTargetListeners) listener();
    };
    window.addEventListener('dsh-office:open-email-message', receive);
    return () => { window.removeEventListener('dsh-office:open-email-message', receive); emailTarget = undefined; };
  }, 'office: To-Do email navigation');
  const panelId = (mailboxId: string) => `${SHARED_EMAIL_PANEL_PREFIX}${mailboxId}`;
  const initialScreen = new URL(window.location.href).searchParams.get('screen');
  const initialMailboxId = /^email\/([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)$/u.exec(initialScreen ?? '')?.[1];
  const createEmailPanel = (selectedMailboxId?: string) => function EmailPanel() {
    const profile = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
    const emailDirectory = useSyncExternalStore(directory.subscribe, directory.getSnapshot, directory.getSnapshot);
    const panelInfo = useSyncExternalStore(ctx.layout.panelInfo.subscribe, ctx.layout.panelInfo.getSnapshot, ctx.layout.panelInfo.getSnapshot);
    const target = useSyncExternalStore(subscribeEmailTarget, emailTargetSnapshot, emailTargetSnapshot);
    const organisationId = profile?.organisationId;
    const scope = `${profile?.userId ?? ''}:${organisationId ?? ''}:${profile?.workspaceId ?? ''}`;
    const todoCreateIdentity: TodoCreateIdentity | undefined = profile?.userId && organisationId && profile.workspaceId
      ? { userId: profile.userId, organisationId, workspaceId: profile.workspaceId } : undefined;
    const [capture, setCapture] = useState<{ readonly scope: string; readonly input: TodoCaptureInput }>();
    const client = useMemo(() => createOfficeClient({ ...(organisationId ? { organisationId } : {}), validateOrganisationResponse: true }), [organisationId]);
    useEffect(() => () => { client.cancelPending(); }, [client, scope]);
    useEffect(() => () => { client.dispose(); }, [client]);
    const ownPanelId = selectedMailboxId ? panelId(selectedMailboxId) : EMAIL_PANEL_ID;
    const [requestedMessage, setRequestedMessage] = useState<{ id: string; scope: string; key: string; demo: boolean }>();
    useEffect(() => {
      if (!target || !profile || target.organisationId !== organisationId || target.userId !== profile.userId || target.workspaceId !== profile.workspaceId || panelInfo.activePanelId !== ownPanelId) return;
      const expectedParent = selectedMailboxId ? `shared:${selectedMailboxId}` : 'inbox@estate-demo.example.com';
      if (target.parentId !== expectedParent) return;
      setRequestedMessage({ id: target.id, scope, key: crypto.randomUUID(), demo: !selectedMailboxId }); emailTarget = undefined;
      for (const listener of emailTargetListeners) listener();
    }, [target, organisationId, panelInfo.activePanelId, ownPanelId, scope, profile]);
    return <DialogActivityProvider active={panelInfo.activePanelId === ownPanelId}>
      {profile?.organisationId && profile.workspaceId ? <EmailPage key={`${scope}:${selectedMailboxId ?? ''}`} organisationId={profile.organisationId} workspaceId={profile.workspaceId}
        addresses={emailDirectory.addresses} directoryLoading={emailDirectory.loading} directoryError={emailDirectory.error}
        {...(selectedMailboxId ? { selectedMailboxId } : {})} {...(requestedMessage?.scope === scope ? { requestedMessageId: requestedMessage.id, requestedMessageKey: requestedMessage.key, forceDemo: requestedMessage.demo } : {})} onAddTodo={input => { setCapture({ scope, input }); }} /> : <p role="status">Opening email…</p>}
      {capture?.scope === scope && todoCreateIdentity ? <TodoCaptureDialog key={JSON.stringify(capture.input)} input={capture.input} identity={todoCreateIdentity} client={client} onClose={() => { setCapture(undefined); }} onSaved={() => { setCapture(undefined); notifyTodoChanged(); }} /> : null}
    </DialogActivityProvider>;
  };
  function WorkspaceDocumentPreview() {
    const profile = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
    const organisationId = profile?.organisationId;
    const scopeKey = `workspace:${profile?.userId ?? ''}:${organisationId ?? ''}:${profile?.workspaceId ?? ''}`;
    const todoCreateIdentity: TodoCreateIdentity | undefined = profile?.userId && organisationId && profile.workspaceId
      ? { userId: profile.userId, organisationId, workspaceId: profile.workspaceId } : undefined;
    const client = useMemo(() => createOfficeClient({ ...(organisationId ? { organisationId } : {}), validateOrganisationResponse: true }), [organisationId]);
    const [capture, setCapture] = useState<{ readonly scope: string; readonly input: TodoCaptureInput }>();
    useEffect(() => () => { client.dispose(); }, [client]);
    return organisationId ? <><DocumentPreviewProvider key={scopeKey} client={client} scopeKey={scopeKey} captureChat={capturePreviewChat} onAddTodo={input => { setCapture({ scope: scopeKey, input }); }}>{null}</DocumentPreviewProvider>{capture?.scope === scopeKey && todoCreateIdentity ? <TodoCaptureDialog key={JSON.stringify(capture.input)} input={capture.input} identity={todoCreateIdentity} client={client} onClose={() => { setCapture(undefined); }} onSaved={() => { setCapture(undefined); notifyTodoChanged(); }} /> : null}</> : null;
  }
  function EmailIcon(props: Record<string, unknown>) {
    const size = typeof props['size'] === 'number' ? props['size'] : 20;
    return <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7" /><rect width="20" height="16" x="2" y="4" rx="2" /></svg>;
  }
  function MailboxBranchIcon(props: Record<string, unknown>) {
    const size = typeof props['size'] === 'number' ? props['size'] : 20;
    return <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M7 4v8a4 4 0 0 0 4 4h6" /><path d="m14 13 3 3-3 3" /></svg>;
  }
  ctx.effect(() => directory.start(), 'office: agency email address directory');
  ctx.effect(() => installWorkspaceStyle(css), 'office: owned view styles');
  ctx.effect(() => {
    const element = document.createElement('div');
    element.dataset['dshDocumentPreview'] = 'true';
    document.body.append(element);
    const root = createRoot(element);
    root.render(<WorkspaceDocumentPreview />);
    return () => { root.unmount(); element.remove(); };
  }, 'office: document preview overlay');
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: EMAIL_PANEL_ID }, createEmailPanel())), 'office: email workbench');
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: EMAIL_PANEL_ID, order: 35, label: () => 'Email' }, EmailIcon)), 'office: email navigation');
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => {
    let remove: (() => void)[] = [];
    let signature = '';
    const sync = () => {
      const addresses = directory.getSnapshot().addresses;
      const nextSignature = addresses.map(item => `${item.id}\u0000${item.label}`).join('\u0001');
      if (signature === nextSignature) return;
      signature = nextSignature;
      for (const cleanup of remove) cleanup();
      remove = addresses.map((address, index) => ctx.slots.register({
        name: 'sidebar.panellist', id: panelId(address.id), order: 35.01 + index / 1000,
        label: () => `↳ ${address.label}`,
      }, MailboxBranchIcon));
    };
    const unsubscribe = directory.subscribe(sync);
    sync();
    return () => { unsubscribe(); for (const cleanup of remove) cleanup(); };
  }), 'office: agency email address navigation');
  ctx.effect(() => ctx.slots.inject('main', () => {
    let remove: (() => void)[] = [];
    let signature = '';
    const sync = () => {
      const addresses = directory.getSnapshot().addresses;
      const mailboxIds = [...new Set([...addresses.map(item => item.id), ...(initialMailboxId ? [initialMailboxId] : [])])];
      const nextSignature = mailboxIds.join('\u0001');
      if (signature === nextSignature) return;
      signature = nextSignature;
      for (const cleanup of remove) cleanup();
      remove = mailboxIds.map(mailboxId => ctx.slots.register({ name: 'main', key: panelId(mailboxId) }, createEmailPanel(mailboxId)));
    };
    const unsubscribe = directory.subscribe(sync);
    sync();
    return () => { unsubscribe(); for (const cleanup of remove) cleanup(); };
  }), 'office: agency shared mailbox panels');
}
