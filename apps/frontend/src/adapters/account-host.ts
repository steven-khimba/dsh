import { createOfficeFrameBridge } from './frame-bridge.js';
import type { WorkspaceLaunch } from '../contracts/application.js';
import type { OfficeClient } from './office-client.js';

const initialURL = new URL(location.href);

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
  const redirect = (value: string) => {
    const url = new URL(value, location.origin);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('The workspace returned an invalid destination.');
    if (embedded && window.top) window.top.location.href = url.href;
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
    async launch(client: OfficeClient, input: WorkspaceLaunch) {
      if (embedded && bridge && input.intent === 'email') {
        bridge.post({ type: 'dsh-office:section', value: 'email', destination: '#email' });
        return;
      }
      if (embedded && bridge && input.intent === 'new' && !input.sessionId) {
        bridge.post({ type: 'dsh-office:new-task', value: input.prompt ?? '' });
        return;
      }
      const result = await client.request<{ url: string }>('/api/workspace/launch', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
      });
      if (typeof result.url !== 'string') throw new Error('The workspace did not return a destination.');
      redirect(result.url);
    },
    linkChat(propertyId: string, instructionId?: string): boolean {
      if (!bridge) return false;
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
