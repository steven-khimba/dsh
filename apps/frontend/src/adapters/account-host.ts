import { createOfficeFrameBridge, trustedOfficeParentMessage } from './frame-bridge.js';
import type { WorkspaceLaunch } from '../contracts/application.js';
import type { OfficeClient } from './office-client.js';
import { isPanelActive, panelActivityVersion, setPanelActive } from './panel-activity.js';

const initialURL = new URL(location.href);

function currentAccountDestination(): string {
  return location.hash.replace(/^#\/?/u, '#');
}

/** Scrub invitation tokens and preserve OAuth return destinations before creating the router. */
export function prepareAccountEntry(): void {
  const url = new URL(location.href);
  if (!url.hash && (url.searchParams.has('connected') || url.searchParams.get('workspaceRestart') === 'pending')) url.hash = '#settings';
  if (url.searchParams.has('invite')) url.searchParams.delete('invite');
  history.replaceState(history.state as unknown, '', url.pathname + url.search + url.hash);
}

export function accountHost() {
  const embedded = location.pathname === '/office-panel' && window.parent !== window;
  const parentOrigin = document.documentElement.dataset['officeParentOrigin'];
  const bridge = embedded && parentOrigin ? createOfficeFrameBridge({ target: window.parent, targetOrigin: parentOrigin }) : undefined;
  const trustedParentOrigin = embedded && parentOrigin ? new URL(parentOrigin).origin : undefined;
  setPanelActive(!embedded);
  let launchVersion = 0;
  const redirect = (value: string, replace = false) => {
    const url = new URL(value, location.origin);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('The workspace returned an invalid destination.');
    if (embedded && window.top) window.top.location.href = url.href;
    else if (replace) location.replace(url.href);
    else location.assign(url.href);
  };
  return {
    embedded,
    invitation: initialURL.searchParams.get('invite'),
    signInStatus: initialURL.searchParams.get('signIn'),
    expectedUserId: embedded ? document.documentElement.dataset['officeUserId'] : undefined,
    requestedOrganisation: embedded ? document.documentElement.dataset['officeOrganisationId'] ?? new URL(location.href).searchParams.get('organisation') : null,
    navigateSection(section: string, hash: string, changePanel: boolean) {
      if (embedded && !bridge) throw new Error('This panel needs to be reopened from your workspace.');
      bridge?.post({ type: changePanel ? 'dsh-office:section' : 'dsh-office:destination', value: section, destination: hash });
    },
    profileChanged() { bridge?.post({ type: 'dsh-office:profile-changed', value: 'updated' }); },
    onProfileRefresh(listener: () => void): () => void {
      if (!embedded || !bridge || !trustedParentOrigin) return () => undefined;
      const receive = (event: MessageEvent<unknown>) => {
        const message = trustedOfficeParentMessage(event, { source: window.parent, origin: trustedParentOrigin });
        if (message?.type === 'dsh-office:panel-activity') setPanelActive(message.active);
        else if (message?.type === 'dsh-office:refresh-profile' && isPanelActive()) listener();
      };
      window.addEventListener('message', receive);
      bridge.post({ type: 'dsh-office:panel-ready' });
      return () => { window.removeEventListener('message', receive); };
    },
    onSignOutRequest(listener: () => void): () => void {
      if (!embedded || !bridge || !trustedParentOrigin) return () => undefined;
      const ready = () => { bridge.post({ type: 'dsh-office:signout-ready' }); };
      const receive = (event: MessageEvent<unknown>) => {
        const message = trustedOfficeParentMessage(event, { source: window.parent, origin: trustedParentOrigin });
        if (message?.type === 'dsh-office:signout-ping') ready();
        else if (message?.type === 'dsh-office:request-signout') listener();
      };
      window.addEventListener('message', receive);
      ready();
      return () => { window.removeEventListener('message', receive); };
    },
    async launch(client: OfficeClient, input: WorkspaceLaunch) {
      if (input.intent === 'account') throw new Error('Account destinations must be opened from the signed-in entry.');
      const requestVersion = ++launchVersion;
      const activityVersion = panelActivityVersion();
      const destination = currentAccountDestination();
      if (embedded && (input.intent === 'email' || input.intent === 'schedule')) {
        if (!bridge) throw new Error('This panel needs to be reopened from your workspace.');
        const section = input.intent === 'schedule' ? 'scheduled' : 'email';
        bridge.post({ type: 'dsh-office:section', value: section, destination: `#${section}` });
        return;
      }
      if (embedded && bridge && input.intent === 'new' && !input.sessionId) {
        bridge.post({ type: 'dsh-office:new-task', value: input.prompt ?? '' });
        return;
      }
      const result = await client.request<{ url: string }>('/api/workspace/launch', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
      });
      if (embedded && (!isPanelActive() || panelActivityVersion() !== activityVersion
        || requestVersion !== launchVersion || currentAccountDestination() !== destination)) {
        // The server may have opened the runtime and issued a short-lived entry
        // ticket. Do not consume it or repeat the request automatically after
        // the user has chosen another screen.
        throw new DOMException('The selected screen changed before the workspace opened. Open the conversation again when you are ready.', 'AbortError');
      }
      if (typeof result.url !== 'string') throw new Error('The workspace did not return a destination.');
      redirect(result.url);
    },
    async enterWorkspace(client: OfficeClient, input: WorkspaceLaunch & { readonly intent: 'account'; readonly section: NonNullable<WorkspaceLaunch['section']>; readonly destination: string }, signal?: AbortSignal) {
      if (embedded) throw new Error('The workspace entry cannot run inside an account panel.');
      const result = await client.request<{ url: string }>('/api/workspace/launch', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), ...(signal ? { signal } : {}),
      });
      signal?.throwIfAborted();
      // Hash changes are synchronous, while React effect cleanup is scheduled.
      // Fence the final redirect against the browser's current destination so
      // a fast stale response cannot win that gap (notably in WebKit).
      if (currentAccountDestination() !== input.destination) throw new DOMException('The workspace destination changed.', 'AbortError');
      if (typeof result.url !== 'string') throw new Error('The workspace did not return a destination.');
      redirect(result.url, true);
    },
    linkChat(propertyId: string, instructionId?: string): boolean {
      if (!bridge) return false;
      launchVersion += 1;
      bridge.post({ type: 'dsh-office:link-private-chat', value: { propertyId, ...(instructionId ? { instructionId } : {}), requestId: crypto.randomUUID() } });
      return true;
    },
    async clearParent(signal?: AbortSignal): Promise<boolean> {
      if (!embedded) return true;
      if (!bridge) return false;
      const nonce = crypto.randomUUID();
      const acknowledged = bridge.waitForSignedOutAck(nonce, signal);
      bridge.post({ type: 'dsh-office:signed-out', value: nonce });
      return acknowledged;
    },
    signInHref(hash: string) {
      const url = new URL('/auth/login', location.origin);
      url.searchParams.set('provider', 'google');
      const invitation = initialURL.searchParams.get('invite');
      if (invitation) url.searchParams.set('invite', invitation);
      if (hash && hash !== '#') url.searchParams.set('returnTo', hash.replace(/^#\/?/u, ''));
      return url.pathname + url.search;
    },
    redirect,
  };
}
