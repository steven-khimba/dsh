import { createOfficeFrameBridge, trustedOfficeParentMessage } from './frame-bridge.js';
import type { WorkspaceLaunch } from '../contracts/application.js';
import type { OfficeClient } from './office-client.js';
import { isPanelActive, panelActivityVersion, setPanelActive } from './panel-activity.js';
import { isOfficePerformanceSample } from './performance-timing.js';
import { installTodoInvalidationForwarder, receiveTodoInvalidation } from './todo-invalidation.js';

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
    async prepareTodoConversation(input: { readonly requestId: string; readonly sessionId: string; readonly prompt: string; readonly propertyId?: string }): Promise<void> {
      if (!embedded || !bridge || !trustedParentOrigin) throw new Error('Open To-Do in your workspace to start a conversation.');
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => { window.removeEventListener('message', receive); reject(new Error('The conversation is still being prepared. Try again.')); }, 30000);
        const receive = (event: MessageEvent<unknown>) => {
          if (event.source !== window.parent || event.origin !== trustedParentOrigin || typeof event.data !== 'object' || event.data === null) return;
          const data = event.data as { type?: unknown; requestId?: unknown; sessionId?: unknown; error?: unknown };
          if (data.type !== 'dsh-office:todo-chat-prepared' || data.requestId !== input.requestId || data.sessionId !== input.sessionId) return;
          window.clearTimeout(timer); window.removeEventListener('message', receive);
          if (typeof data.error === 'string') reject(new Error(data.error)); else resolve();
        };
        window.addEventListener('message', receive);
        bridge.post({ type: 'dsh-office:prepare-todo-chat', value: input });
      });
    },
    openTodoConversation(requestId: string, sessionId: string) { bridge?.post({ type: 'dsh-office:open-todo-chat', value: { requestId, sessionId } }); },
    onProfileRefresh(listener: () => void): () => void {
      if (!embedded || !bridge || !trustedParentOrigin) return () => undefined;
      let backSupported = false;
      let lastAvailable: boolean | undefined;
      const findBack = (): HTMLButtonElement | undefined => {
        if (!isPanelActive() || document.querySelector('dialog[open]')) return undefined;
        const target = [...document.querySelectorAll<HTMLButtonElement>('button[data-office-back]')].reverse().find(button => {
          if (button.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
          for (let element = button.parentElement; element; element = element.parentElement) {
            const style = getComputedStyle(element);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
          }
          return true;
        });
        return target && !target.matches(':disabled') ? target : undefined;
      };
      const updateBack = () => {
        if (!backSupported) return;
        const available = findBack() !== undefined;
        if (available !== lastAvailable) { lastAvailable = available; bridge.post({ type: 'dsh-office:back-state', available }); }
      };
      const observer = new MutationObserver(updateBack);
      const stopTodoForwarding = installTodoInvalidationForwarder(() => { bridge.post({ type: 'dsh-office:todo-invalidated' }); });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'inert', 'disabled', 'open', 'style', 'class'] });
      const forwardPerformance = (event: Event) => {
        const value: unknown = (event as CustomEvent<unknown>).detail;
        if (isOfficePerformanceSample(value)) bridge.post({ type: 'dsh-office:performance', value });
      };
      const receive = (event: MessageEvent<unknown>) => {
        const message = trustedOfficeParentMessage(event, { source: window.parent, origin: trustedParentOrigin });
        if (message?.type === 'dsh-office:todo-invalidated') receiveTodoInvalidation();
        else if (message?.type === 'dsh-office:panel-activity') { setPanelActive(message.active); updateBack(); }
        else if (message?.type === 'dsh-office:back-support') {
          backSupported = true;
          document.documentElement.dataset['officeShellBack'] = '';
          updateBack();
        } else if (message?.type === 'dsh-office:back' && backSupported) findBack()?.click();
        else if (message?.type === 'dsh-office:refresh-profile' && isPanelActive()) listener();
      };
      window.addEventListener('message', receive);
      window.addEventListener('dsh-office:performance', forwardPerformance);
      bridge.post({ type: 'dsh-office:panel-ready' });
      return () => {
        stopTodoForwarding(); observer.disconnect(); delete document.documentElement.dataset['officeShellBack'];
        window.removeEventListener('message', receive);
        window.removeEventListener('dsh-office:performance', forwardPerformance);
      };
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
