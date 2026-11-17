import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('an expired launch requires explicit review before reserving a new conversation', async ({ page }) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const previousSession = '22222222-2222-4222-8222-222222222222';
  await page.addInitScript(({ taskId, sessionId }) => {
    if (location.pathname !== '/office-panel') return;
    sessionStorage.setItem(`dsh.todo.launch.proof-user.proof-org.${taskId}`, JSON.stringify({
      requestId: '33333333-3333-4333-8333-333333333333', sessionId, expectedRevision: 1,
      promptFingerprint: 'a'.repeat(64), savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
    }));
  }, { taskId: id, sessionId: previousSession });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const task = { id, title: 'Call the vendor', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [previousSession], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let linked = 0;
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/conversations/reserve') || path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations')) { linked += 1; return route.fulfill({ headers, json: { task } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.evaluate(() => {
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:abandon-todo-chat' && data.value) (window as unknown as { abandonedTodo: { requestId: string; sessionId: string } }).abandonedTodo = data.value;
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value } }));
      if (data.type === 'dsh-office:open-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-opened', ...data.value } }));
    });
  });
  await page.getByRole('button', { name: 'Start conversation' }).click();
  const review = page.getByRole('dialog', { name: 'Review previous conversation' });
  await expect(review).toBeVisible();
  await expect(review.getByRole('button', { name: 'Open previous conversation' })).toBeVisible();
  expect(linked).toBe(0);
  await review.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Start conversation' }).click();
  await expect(review).toBeVisible();
  expect(linked).toBe(0);
  await review.getByRole('button', { name: 'Start a new conversation' }).click();
  await expect.poll(() => linked).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { abandonedTodo?: { requestId: string; sessionId: string } }).abandonedTodo)).toEqual({ requestId: '33333333-3333-4333-8333-333333333333', sessionId: previousSession });
});

test('an expired launch remains reviewable while the linked campaign is offline', async ({ page }) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const sessionId = '22222222-2222-4222-8222-222222222222';
  await page.addInitScript(({ taskId, session }) => {
    if (location.pathname !== '/office-panel') return;
    sessionStorage.setItem(`dsh.todo.launch.proof-user.proof-org.${taskId}`, JSON.stringify({
      requestId: '33333333-3333-4333-8333-333333333333', sessionId: session, expectedRevision: 1,
      promptFingerprint: 'a'.repeat(64), savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
    }));
  }, { taskId: id, session: sessionId });
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  const task = { id, title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [{ type: 'marketing', id: 'campaign-1' }], conversations: [sessionId], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' }; let campaignReads = 0;
  await page.route('**/api/estate-agents/campaigns/**', route => { campaignReads += 1; return route.fulfill({ status: 503, headers, json: { error: 'Campaign offline' } }); });
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await page.getByRole('button', { name: 'Start conversation' }).click();
  const review = page.getByRole('dialog', { name: 'Review previous conversation' });
  await expect(review.getByRole('button', { name: 'Open previous conversation' })).toBeVisible();
  expect(campaignReads).toBe(0);
});
