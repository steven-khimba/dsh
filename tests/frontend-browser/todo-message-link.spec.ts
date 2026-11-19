import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('a linked message is reauthorised before requesting its exact native sequence', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const source = { type: 'message', id: '42', parentId: 'private-chat' };
  const task = { id: '11111111-1111-4111-8111-111111111111', title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [source], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  let available = false;
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/sources/0')) return available
      ? route.fulfill({ headers, json: { source } })
      : route.fulfill({ status: 404, headers, json: { error: 'Linked message is unavailable.' } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    return route.fulfill({ status: 404, headers });
  });
  let nativeTarget: { sessionId?: unknown; sequence?: unknown } | undefined;
  await page.exposeFunction('recordTodoMessageTarget', (value: { sessionId?: unknown; sequence?: unknown }) => { nativeTarget = value; });
  await page.addInitScript(() => {
    if (window.top !== window) return;
    window.addEventListener('message', event => {
      if (typeof event.data !== 'object' || event.data === null || event.data.type !== 'dsh-office:open-todo-message') return;
      const value = event.data.value as { requestId?: unknown; sessionId?: unknown; sequence?: unknown };
      (window as unknown as { recordTodoMessageTarget(value: unknown): Promise<void> }).recordTodoMessageTarget(value).catch(() => undefined);
      if (event.source && typeof value.requestId === 'string') (event.source as Window).postMessage({
        type: 'dsh-office:todo-message-opened', requestId: value.requestId,
        sessionId: value.sessionId, sequence: value.sequence,
      }, { targetOrigin: event.origin });
    });
  });
  await page.goto('/account-proof#todo');
  await page.getByRole('button', { name: 'Follow up', exact: true }).click();
  const link = page.getByRole('button', { name: 'Linked conversation message', exact: true });
  await link.click();
  await expect(page.getByRole('dialog', { name: 'Edit to-do' }).getByRole('alert')).toContainText('unavailable');
  expect(nativeTarget).toBeUndefined();
  available = true;
  await link.click();
  await expect.poll(() => nativeTarget).toEqual({ sessionId: 'private-chat', sequence: 42, requestId: expect.any(String) });
});

test('closing the editor cancels an in-flight exact-message request', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const source = { type: 'message', id: '42', parentId: 'private-chat' };
  const task = { id: '11111111-1111-4111-8111-111111111111', title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [source], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/sources/0')) return route.fulfill({ headers, json: { source } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    return route.fulfill({ status: 404, headers });
  });
  const messages: { type?: unknown; value?: { requestId?: unknown } }[] = [];
  await page.exposeFunction('recordTodoMessageBridge', (value: { type?: unknown; value?: { requestId?: unknown } }) => { messages.push(value); });
  await page.addInitScript(() => {
    if (window.top !== window) return;
    window.addEventListener('message', event => {
      if (typeof event.data !== 'object' || event.data === null || !['dsh-office:open-todo-message', 'dsh-office:cancel-todo-message'].includes(event.data.type)) return;
      (window as unknown as { recordTodoMessageBridge(value: unknown): Promise<void> }).recordTodoMessageBridge(event.data).catch(() => undefined);
    });
  });
  await page.goto('/account-proof#todo');
  await page.getByRole('button', { name: 'Follow up', exact: true }).click();
  await page.getByRole('button', { name: 'Linked conversation message', exact: true }).click();
  await expect.poll(() => messages.find(message => message.type === 'dsh-office:open-todo-message')).toBeDefined();
  await page.getByRole('dialog', { name: 'Edit to-do' }).getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => messages.find(message => message.type === 'dsh-office:cancel-todo-message')).toEqual({
    type: 'dsh-office:cancel-todo-message', value: { requestId: expect.any(String), sessionId: 'private-chat', sequence: 42 },
  });
  const opened = messages.find(message => message.type === 'dsh-office:open-todo-message');
  const cancelled = messages.find(message => message.type === 'dsh-office:cancel-todo-message');
  expect(cancelled?.value?.requestId).toBe(opened?.value?.requestId);
});
