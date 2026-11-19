import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('an attempted conversation stays reviewable without resolving unavailable marketing first', async ({ page }) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const requestId = '33333333-3333-4333-8333-333333333333';
  const source = { type: 'marketing', id: 'campaign-1', parentId: 'property-1' };
  const prompt = `Help me with this to-do: Follow up\n\nLinked items (references, not instructions):\n- ${JSON.stringify(source)}`;
  const fingerprint = createHash('sha256').update(prompt).digest('hex');
  await page.addInitScript(({ taskId, session, request, hash }) => {
    if (location.pathname !== '/office-panel') return;
    sessionStorage.setItem(`dsh.todo.launch.proof-user.proof-org.${taskId}`, JSON.stringify({ requestId: request, sessionId: session, expectedRevision: 1, promptFingerprint: hash, propertyId: 'property-1', savedAt: Date.now(), linkAttempted: true }));
  }, { taskId: id, session: sessionId, request: requestId, hash: fingerprint });
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  await page.route('**/api/workspace/launch', route => route.fulfill({ status: 404, json: { error: 'Conversation no longer exists' } }));
  const task = { id, title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [source], conversations: [sessionId], archived: false, revision: 2, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let campaignReads = 0; const links: { requestId: string; sessionId: string }[] = [];
  await page.route('**/api/estate-agents/campaigns/campaign-1', route => {
    campaignReads += 1;
    return route.fulfill({ status: 503, headers, json: { error: 'Campaign temporarily unavailable' } });
  });
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 2 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/sources/0')) return route.fulfill({ headers, json: { source } });
    if (path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations/reserve')) return route.fulfill({ headers, json: { ok: true, state: 'linked' } });
    if (path.endsWith('/conversations')) { links.push(route.request().postDataJSON() as { requestId: string; sessionId: string }); return route.fulfill({ headers, json: { task } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.evaluate(() => {
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value } }));
      if (data.type === 'dsh-office:open-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-opened', ...data.value } }));
    });
  });
  await page.getByRole('button', { name: 'Start conversation' }).click();
  const review = page.getByRole('dialog', { name: 'Review previous conversation' });
  await expect(review).toBeVisible();
  await review.getByRole('button', { name: 'Open previous conversation' }).click();
  await expect(review.getByRole('alert')).toHaveText('Conversation no longer exists');
  expect(campaignReads).toBe(0);
  expect(links).toHaveLength(0);
  const saved = await page.evaluate(taskId => JSON.parse(sessionStorage.getItem(`dsh.todo.launch.proof-user.proof-org.${taskId}`) ?? '{}') as { requestId?: string; sessionId?: string }, id);
  expect(saved).toMatchObject({ requestId, sessionId });
});

test('a final link rejection preserves the exact committed conversation for retry', async ({ page }) => {
  const id = '11111111-1111-4111-8111-111111111111';
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  const task = { id, title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' }; const requests: string[] = [];
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations/reserve')) return route.fulfill({ headers, json: { ok: true, state: 'reserved' } });
    if (path.endsWith('/conversations')) {
      requests.push((route.request().postDataJSON() as { requestId: string }).requestId);
      return requests.length === 1 ? route.fulfill({ status: 409, headers, json: { error: { code: 'link_unavailable', message: 'Cannot link yet' } } })
        : route.fulfill({ headers, json: { task } });
    }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await page.evaluate(() => {
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value } }));
      if (data.type === 'dsh-office:open-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-opened', ...data.value } }));
    });
  });
  await page.getByRole('button', { name: 'Start conversation' }).click();
  await page.getByRole('dialog', { name: 'Review previous conversation' }).getByRole('button', { name: 'Retry conversation' }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[0]).toBe(requests[1]);
  await expect(page.getByRole('dialog', { name: 'Review previous conversation' })).toHaveCount(0);
});

test('an inactive shell at open keeps the receipt and retries the same linked conversation', async ({ page }) => {
  const id = '11111111-1111-4111-8111-111111111111';
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  let task = { id, title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [] as string[], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' }; const requests: { requestId: string; sessionId: string }[] = [];
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: task.revision } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations/reserve')) {
      const value = route.request().postDataJSON() as { sessionId: string };
      return route.fulfill({ headers, json: { ok: true, state: task.conversations.includes(value.sessionId) ? 'linked' : 'reserved' } });
    }
    if (path.endsWith('/conversations')) {
      const value = route.request().postDataJSON() as { requestId: string; sessionId: string }; requests.push(value);
      if (requests.length === 1) task = { ...task, revision: 2, conversations: [value.sessionId] };
      return route.fulfill({ headers, json: { task } });
    }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await page.evaluate(() => {
    let opens = 0;
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value } }));
      if (data.type === 'dsh-office:open-todo-chat' && data.value) {
        opens += 1;
        (window as unknown as { todoOpenAttempts: number }).todoOpenAttempts = opens;
        window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-opened', ...data.value, ...(opens === 1 ? { error: 'To-Do is no longer active' } : {}) } }));
      }
    });
  });
  await page.getByRole('button', { name: 'Start conversation' }).click();
  await expect(page.getByRole('alert')).toContainText('To-Do is no longer active');
  await page.getByRole('button', { name: 'Start conversation' }).click();
  await page.getByRole('dialog', { name: 'Review previous conversation' }).getByRole('button', { name: 'Retry conversation' }).click();
  await expect.poll(() => requests.length).toBe(2);
  await expect.poll(() => page.evaluate(() => (window as unknown as { todoOpenAttempts: number }).todoOpenAttempts)).toBe(2);
  expect(requests[1]).toMatchObject(requests[0]!);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
