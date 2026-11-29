import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BROWSER_DENIED_BODY_DRAIN_LIMIT, browserEventAllowed, browserFetchAllowed,
  browserPolicySource, browserRemoteAllowed, drainDeniedBrowserRequest,
} from '../runtime/browser-policy.mjs';
import {
  assertBrowserPolicyUnpatched, patchAuthenticationSource, patchBrowserPolicy, patchConnectionSource, patchGatewaySource,
} from '../runtime/patch-browser-policy.mjs';

const temporary: string[] = [];
const require = createRequire(import.meta.url);
afterEach(async () => Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))));

describe('browser product policy', () => {
  it('allows retained chat and schedule operations while denying management operations', () => {
    expect(browserRemoteAllowed('session/prompt')).toBe(true);
    expect(browserRemoteAllowed('session/follow')).toBe(true);
    expect(browserRemoteAllowed('schedule/edit')).toBe(true);
    expect(browserRemoteAllowed('officeKit/generation')).toBe(true);
    expect(browserRemoteAllowed('officeKit/render')).toBe(true);
    expect(browserRemoteAllowed('officeToPdf/render')).toBe(false);
    expect(browserRemoteAllowed('$events')).toBe(true);
    for (const endpoint of [
      'messageFeedback/delete', 'messageFeedback/list', 'messageFeedback/put',
      'sessionStatus/follow', 'sessionStatus/mark',
      'workspace/archiveSession', 'workspace/create', 'workspace/delete', 'workspace/follow',
      'workspace/initializeDefault', 'workspace/insertBefore',
      'workspace/pinSession', 'workspace/rename', 'workspace/unarchiveSession', 'workspace/unpinSession',
    ]) expect(browserRemoteAllowed(endpoint)).toBe(true);
    for (const endpoint of [
      '$host/isLoopback', 'actionCards/act', 'agentPresets/read',
      'cotTranslation/limits', 'cotTranslation/translate', 'schedule/view',
      'session/canOpenWorkspacePath', 'session/initializeDefaultModel', 'sessionStatus/delete',
      'workspace/insertSessionBefore',
    ]) expect(browserRemoteAllowed(endpoint)).toBe(false);
    expect(browserRemoteAllowed('pluginManager/installBundle')).toBe(false);
    expect(browserRemoteAllowed('settings/mutate')).toBe(false);
    expect(browserRemoteAllowed('session/openWorkspacePath')).toBe(false);
    expect(browserRemoteAllowed('newPlugin/newMethod')).toBe(false);
  });

  it('limits forwarded events to the retained browser workflows', () => {
    expect(browserEventAllowed('api-session/status')).toBe(true);
    expect(browserEventAllowed('user-questions/request')).toBe(true);
    expect(browserEventAllowed('schedule/changed')).toBe(true);
    expect(browserEventAllowed('plugin-manager/install-state')).toBe(false);
    expect(browserEventAllowed('new-plugin/changed')).toBe(false);
  });

  it('filters actions inside shared email routes', async () => {
    const request = (path: string, action: string) => new Request(`https://workspace.example${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
    });
    expect(await browserFetchAllowed(request('/api/dsh-email/mailbox', 'read'))).toBe(true);
    expect(await browserFetchAllowed(request('/api/dsh-email/drafts', 'update'))).toBe(true);
    expect(await browserFetchAllowed(request('/api/dsh-email/drafts', 'saveRules'))).toBe(false);
    for (const action of ['rules', 'saveRules', 'matchRules']) expect(await browserFetchAllowed(request('/api/dsh-email/drafts/upload', action))).toBe(false);
    expect(await browserFetchAllowed(new Request('https://workspace.example/api/dsh-email/drafts/upload', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array([1]),
    }))).toBe(true);
    expect(await browserFetchAllowed(request('/api/dsh-email/tasks', 'save'))).toBe(false);
    for (const [path, method] of [
      ['/api/changes.summary', 'GET'], ['/api/changes.diff', 'GET'], ['/api/changes.open', 'POST'],
      ['/api/present.host', 'GET'], ['/api/present.open', 'POST'],
    ] as const) expect(await browserFetchAllowed(new Request(`https://workspace.example${path}`, { method }))).toBe(false);
    expect(await browserFetchAllowed(request('/api/unknown', 'read'))).toBe(false);
  });

  it('allows only read access to configured Microsoft shared-mailbox routes', async () => {
    for (const path of [
      '/api/agency-email-addresses',
      '/api/email/microsoft/shared/naas/inbox',
      '/api/email/microsoft/shared/maynooth/messages/AAMk%2Bmessage%3D',
    ]) expect(await browserFetchAllowed(new Request(`https://workspace.example${path}`))).toBe(true);
    for (const path of [
      '/api/email/microsoft/shared/not_valid/inbox',
      '/api/email/microsoft/shared/naas/messages/a/b',
      '/api/email/microsoft/inbox',
    ]) expect(await browserFetchAllowed(new Request(`https://workspace.example${path}`))).toBe(false);
    expect(await browserFetchAllowed(new Request('https://workspace.example/api/agency-email-addresses', { method: 'PUT' }))).toBe(false);
    expect(await browserFetchAllowed(new Request('https://workspace.example/api/email/microsoft/shared/naas/inbox', { method: 'POST' }))).toBe(false);
  });

  it('applies the native mailbox and draft JSON limits before dispatch', async () => {
    const allowed = new Request('https://workspace.example/api/dsh-email/mailbox', {
      method: 'POST', body: JSON.stringify({ action: 'list' }),
    });
    expect(await browserFetchAllowed(allowed)).toBe(true);
    expect(await allowed.json()).toEqual({ action: 'list' });

    for (const [route, action, limit] of [['mailbox', 'list', 16 * 1024], ['drafts', 'update', 256 * 1024]] as const) {
      const body = JSON.stringify({ action, text: 'a'.repeat(limit) });
      const request = new Request(`https://workspace.example/api/dsh-email/${route}`, { method: 'POST', body });
      expect(request.headers.has('content-length')).toBe(false);
      expect(await browserFetchAllowed(request)).toBe(false);
    }
  });

  it('allows only POST access to the authenticated AI reply proposal route', async () => {
    expect(await browserFetchAllowed(new Request('https://workspace.example/api/email/ai-reply', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }))).toBe(true);
    expect(await browserFetchAllowed(new Request('https://workspace.example/api/email/ai-reply'))).toBe(false);
    expect(await browserFetchAllowed(new Request('https://workspace.example/api/email/ai-reply/other', {
      method: 'POST', body: '{}',
    }))).toBe(false);
  });

  it('allows both native session export phases but no mutating method', async () => {
    for (const method of ['GET', 'HEAD']) {
      expect(await browserFetchAllowed(new Request('https://workspace.example/api/session.export', { method }))).toBe(true);
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect(await browserFetchAllowed(new Request('https://workspace.example/api/session.export', { method }))).toBe(false);
    }
  });

  it('drains only declared, bounded denied request bodies', async () => {
    const smallBody = JSON.stringify({ action: 'rules' });
    const small = new Request('https://workspace.example/api/dsh-email/drafts/upload', {
      method: 'POST', headers: { 'content-length': String(Buffer.byteLength(smallBody)) }, body: smallBody,
    });
    expect(await drainDeniedBrowserRequest(small)).toBe(true);
    expect(small.bodyUsed).toBe(true);

    const undeclared = new Request('https://workspace.example/api/dsh-email/drafts/upload', {
      method: 'POST', body: smallBody,
    });
    expect(await drainDeniedBrowserRequest(undeclared)).toBe(false);
    expect(undeclared.bodyUsed).toBe(false);

    const oversized = new Request('https://workspace.example/api/dsh-email/drafts/upload', {
      method: 'POST', headers: { 'content-length': String(BROWSER_DENIED_BODY_DRAIN_LIMIT + 1) }, body: smallBody,
    });
    expect(await drainDeniedBrowserRequest(oversized)).toBe(false);
    expect(oversized.bodyUsed).toBe(false);
  });

  it('patches and syntax-checks the actual pinned upstream bundles', async () => {
    const [gateway, connection, authentication] = await Promise.all([
      readFile(require.resolve('@deepseek-ai/dsh-api-gateway'), 'utf8'),
      readFile(require.resolve('@deepseek-ai/dsh-client-connection'), 'utf8'),
      readFile(require.resolve('@deepseek-ai/dsh-host-authentication-token'), 'utf8'),
    ]);
    const patchedGateway = patchGatewaySource(gateway);
    const patchedConnection = patchConnectionSource(connection);
    const patchedAuthentication = patchAuthenticationSource(authentication);
    expect(patchedGateway).toContain('__dshOfficeBrowserRemoteAllowed(endpoint)');
    expect(patchedGateway).toContain('__dshOfficeBrowserEventAllowed(frame.event)');
    expect(patchedGateway).toContain('__dshOfficeBrowserEventAllowed(pending.source.event)');
    expect(patchedConnection).toContain('await __dshOfficeBrowserFetchAllowed(request)');
    expect(patchedConnection).toContain('await __dshOfficeBrowserDrainDeniedRequest(request)');
    expect(patchedConnection).toContain('this.browserPeer.__dshOfficeBrowser = true');
    expect(patchedAuthentication).toContain('peer.__dshOfficeBrowser = true');
    expect(patchGatewaySource(patchedGateway)).toBe(patchedGateway);
    expect(patchConnectionSource(patchedConnection)).toBe(patchedConnection);
    expect(patchAuthenticationSource(patchedAuthentication)).toBe(patchedAuthentication);
    expect(() => patchGatewaySource(patchedGateway.replace(
      '__dshOfficeBrowserEventAllowed(frame.event)) continue',
      '__dshOfficeBrowserEventAllowed(frame.event)) void 0',
    ))).toThrow('enforcement is incomplete');
    expect(() => patchAuthenticationSource(patchedAuthentication.replace(
      'peer.__dshOfficeBrowser = true', 'peer.__dshOfficeBrowser = false',
    ))).toThrow('enforcement is incomplete');
    expect(() => patchGatewaySource(patchedGateway.replace(
      '/api/agency-email-addresses', '/api/arbitrary-write-surface',
    ))).toThrow('does not contain the reviewed policy source');
    expect(() => patchGatewaySource(patchedGateway.replace(
      /browser product patch sha256=[a-f\d]{64}/u,
      'browser product patch sha256=0000000000000000000000000000000000000000000000000000000000000000',
    ))).toThrow('unreviewed stale manifest digest');
    expect(() => patchGatewaySource(patchedGateway.replace(
      /browser product patch sha256=[a-f\d]{64}/u,
      'browser product patch sha256=4aea29aeb318664c8b2818aab763317d628b8754ef23b1c6d77af3d887d02cca',
    ))).toThrow('does not match its reviewed manifest digest');

    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-policy-'));
    temporary.push(directory);
    const gatewayPath = join(directory, 'gateway.mjs');
    const connectionPath = join(directory, 'connection.mjs');
    const authenticationPath = join(directory, 'authentication.mjs');
    await Promise.all([
      writeFile(gatewayPath, patchedGateway), writeFile(connectionPath, patchedConnection),
      writeFile(authenticationPath, patchedAuthentication),
    ]);
    execFileSync(process.execPath, ['--check', gatewayPath]);
    execFileSync(process.execPath, ['--check', connectionPath]);
    execFileSync(process.execPath, ['--check', authenticationPath]);
  });

  it('patches real bundle files and refuses a lingering opt-in proof patch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-browser-policy-files-'));
    temporary.push(directory);
    const gatewayPath = join(directory, 'gateway.mjs');
    const connectionPath = join(directory, 'connection.mjs');
    const authenticationPath = join(directory, 'authentication.mjs');
    await Promise.all([
      writeFile(gatewayPath, await readFile(require.resolve('@deepseek-ai/dsh-api-gateway'), 'utf8')),
      writeFile(connectionPath, await readFile(require.resolve('@deepseek-ai/dsh-client-connection'), 'utf8')),
      writeFile(authenticationPath, await readFile(require.resolve('@deepseek-ai/dsh-host-authentication-token'), 'utf8')),
    ]);
    await assertBrowserPolicyUnpatched({ gatewayPath, connectionPath, authenticationPath });
    await patchBrowserPolicy({ gatewayPath, connectionPath, authenticationPath });
    await expect(assertBrowserPolicyUnpatched({ gatewayPath, connectionPath, authenticationPath })).rejects.toThrow(
      'while DSH_ENABLE_BROWSER_PRODUCT_POLICY is disabled',
    );
  });

  it('embeds the same reviewed policy used by the unit-level decisions', async () => {
    const source = browserPolicySource();
    const evaluate = new Script(`${source}\n({ remote: __dshOfficeBrowserRemoteAllowed, event: __dshOfficeBrowserEventAllowed, fetch: __dshOfficeBrowserFetchAllowed });`).runInNewContext({
      Request, URL,
    }) as {
      remote(endpoint: string): boolean;
      event(event: string): boolean;
      fetch(request: Request): Promise<boolean>;
    };
    expect(evaluate.remote('session/prompt')).toBe(true);
    expect(evaluate.remote('workspace/initializeDefault')).toBe(true);
    expect(evaluate.remote('workspace/insertBefore')).toBe(true);
    expect(evaluate.remote('workspace/insertSessionBefore')).toBe(false);
    expect(evaluate.remote('messageFeedback/put')).toBe(true);
    expect(evaluate.remote('schedule/view')).toBe(false);
    expect(evaluate.remote('actionCards/act')).toBe(false);
    expect(evaluate.remote('pluginManager/listPlugins')).toBe(false);
    expect(evaluate.event('schedule/changed')).toBe(true);
    expect(evaluate.event('plugin-manager/changed')).toBe(false);
    expect(await evaluate.fetch(new Request('https://workspace.example/api/dsh-email/drafts', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'saveRules' }),
    }))).toBe(false);
    expect(await evaluate.fetch(new Request('https://workspace.example/api/dsh-email/drafts/upload', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'rules' }),
    }))).toBe(false);
  });
});
