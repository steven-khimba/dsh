import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('To-Do supports its list, editing and archived tasks on desktop and mobile', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  let task = { id: '11111111-1111-4111-8111-111111111111', title: 'Call the vendor', notes: '', dueDate: null as string | null,
    priority: 'normal', status: 'todo', checklist: [] as { id: string; title: string; done: boolean }[], sources: [], conversations: ['private-chat-one'],
    archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname.endsWith('/preferences')) {
      await route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } }); return;
    }
    if (url.pathname.endsWith('/recent')) { await route.fulfill({ headers, json: { changes: [] } }); return; }
    if (url.pathname.endsWith('/tasks') && method === 'GET') {
      const archived = url.searchParams.get('archived') === 'true';
      await route.fulfill({ headers, json: { tasks: task.archived === archived ? [task] : [], boardRevision: task.revision, nextCursor: null } }); return;
    }
    if (url.pathname.endsWith(task.id) && method === 'PATCH') {
      const body = route.request().postDataJSON() as Partial<typeof task> & { expectedRevision: number };
      expect(body.expectedRevision).toBe(task.revision);
      const { expectedRevision: _expectedRevision, ...fields } = body;
      task = { ...task, ...fields, revision: task.revision + 1 };
      await route.fulfill({ headers, json: { task, boardRevision: task.revision } }); return;
    }
    await route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await expect(page.locator('.todo-list .todo-card')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Board', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'List', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Call the vendor', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open conversation 1' })).toBeVisible();
  await page.getByLabel('Notes').fill('Ask about the viewing.');
  await page.getByLabel('New checklist item').fill('Confirm time');
  await page.getByRole('button', { name: 'Add step' }).click();
  await expect(page.getByRole('dialog', { name: 'Edit to-do' }).getByRole('button', { name: 'Archive', exact: true })).toBeDisabled();
  await expect(page.getByRole('dialog', { name: 'Edit to-do' }).getByRole('button', { name: 'Start conversation', exact: true })).toBeDisabled();
  await page.getByLabel('Move Call the vendor', { exact: true }).selectOption('waiting');
  await expect.poll(() => task.status).toBe('waiting');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('button', { name: 'Call the vendor', exact: true }).click();
  await expect(page.getByLabel('Notes')).toHaveValue('Ask about the viewing.');
  await expect(page.getByLabel('Move Call the vendor', { exact: true })).toHaveValue('waiting');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByText('0/1 steps')).toBeVisible();
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width < 768 ? 740 : 900 });
    await expect.poll(() => page.locator('html').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  }
  await page.getByRole('button', { name: 'Call the vendor', exact: true }).click();
  const editorDialog = page.getByRole('dialog', { name: 'Edit to-do' });
  await editorDialog.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(editorDialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await page.getByRole('button', { name: 'Call the vendor', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const deleteDialog = page.getByRole('alertdialog', { name: 'Delete to-do' });
  await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(deleteDialog.getByRole('alert')).toHaveText('Not found');
  await deleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Call the vendor', exact: true }).click();
  await page.getByRole('button', { name: 'Restore' }).click();
  await page.getByRole('button', { name: 'Back to tasks' }).click();
  await expect(page.getByRole('button', { name: 'Call the vendor', exact: true })).toBeVisible();
});

test('a trusted prepare action creates a linked draft without sending a prompt', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const id = '11111111-1111-4111-8111-111111111111';
  const task = { id, title: 'Call the vendor', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let links = 0; let prompts = 0;
  await page.route('**/api/session/prompt', route => { prompts += 1; return route.abort(); });
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/conversations/reserve') || path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations')) { links += 1; return route.fulfill({ headers, json: { task } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.evaluate(({ taskId }) => {
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) {
        const saved = JSON.parse(sessionStorage.getItem(`dsh.todo.launch.proof-user.proof-org.${taskId}`) ?? '{}') as { linkAttempted?: boolean };
        (window as unknown as { todoCommitWasMarked: boolean }).todoCommitWasMarked = saved.linkAttempted === true;
        window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value } }));
      }
      if (data.type === 'dsh-office:open-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-opened', ...data.value } }));
    });
    window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-prepare-request', taskId, requestId: crypto.randomUUID() } }));
  }, { taskId: id });
  await expect.poll(() => links).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { todoCommitWasMarked?: boolean }).todoCommitWasMarked)).toBe(true);
  expect(prompts).toBe(0);
});

for (const uncertain of [false, true]) test(`commit ${uncertain ? 'uncertainty requires exact retry' : 'rejection cancels the reservation'} safely`, async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const id = '11111111-1111-4111-8111-111111111111';
  let task = { id, title: 'Call vendor', notes: '', dueDate: null as string | null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [] as string[], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let unlinks = 0;
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/conversations/reserve') || path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations')) { const body = route.request().postDataJSON() as { sessionId: string }; task = { ...task, revision: 2, conversations: [body.sessionId] }; return route.fulfill({ headers, json: { task } }); }
    if (path.endsWith('/unlink')) { unlinks += 1; return route.fulfill({ headers, json: { ok: true } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.evaluate(isUncertain => {
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value, error: 'Could not commit', uncertain: isUncertain } }));
    });
  }, uncertain);
  await page.getByRole('button', { name: 'Start conversation' }).click();
  if (uncertain) await expect(page.getByRole('dialog', { name: 'Review previous conversation' })).toBeVisible();
  else await expect(page.getByRole('alert')).toContainText('Could not commit');
  expect(unlinks).toBe(0);
});

for (const origin of ['button', 'agent'] as const) test(`an uncertain sourced ${origin} conversation commit retries the same session after refreshing the linked task`, async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  const id = '11111111-1111-4111-8111-111111111111';
  let task = { id, title: 'Call vendor', notes: '', dueDate: null as string | null, priority: 'normal', status: 'todo', checklist: [], sources: [{ type: 'email', id: 'message-1', parentId: 'inbox@estate-demo.example.com' }], conversations: [] as string[], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  const linkedSessions: string[] = [];
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/sources/0')) return Number(url.searchParams.get('revision')) === task.revision ? route.fulfill({ headers, json: { source: task.sources[0] } }) : route.fulfill({ status: 409, headers, json: { error: { code: 'revision_conflict', message: 'Task changed' } } });
    if (path.endsWith('/conversations/reserve') || path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations')) {
      const body = route.request().postDataJSON() as { sessionId: string }; linkedSessions.push(body.sessionId);
      if (task.revision === 1) task = { ...task, revision: 2, conversations: [body.sessionId] };
      return route.fulfill({ headers, json: { task } });
    }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.evaluate(() => {
    let commits = 0;
    (window as unknown as { openedTodoSession?: string; todoCommitCount: number }).todoCommitCount = 0;
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) { commits += 1; (window as unknown as { todoCommitCount: number }).todoCommitCount = commits; window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value, ...(commits === 1 ? { error: 'Acknowledgement lost', uncertain: true } : {}) } })); }
      if (data.type === 'dsh-office:open-todo-chat' && data.value) { (window as unknown as { openedTodoSession: string }).openedTodoSession = data.value.sessionId; window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-opened', ...data.value } })); }
    });
  });
  if (origin === 'agent') await page.evaluate(taskId => { window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-prepare-request', taskId, requestId: crypto.randomUUID() } })); }, id);
  else await page.getByRole('button', { name: 'Start conversation' }).click();
  await page.getByRole('dialog', { name: 'Review previous conversation' }).getByRole('button', { name: 'Retry conversation' }).click();
  await expect.poll(() => linkedSessions.length).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as unknown as { todoCommitCount: number }).todoCommitCount)).toBe(2);
  await expect.poll(() => page.evaluate(() => (window as unknown as { openedTodoSession?: string }).openedTodoSession)).toBe(linkedSessions[0]);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('revocation before commit cancels without creating or unlinking a conversation', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  const id = '11111111-1111-4111-8111-111111111111';
  let task = { id, title: 'Call vendor', notes: '', dueDate: null as string | null, priority: 'normal', status: 'todo', checklist: [], sources: [{ type: 'email', id: 'message-1', parentId: 'inbox@estate-demo.example.com' }], conversations: [] as string[], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let sourceReads = 0, unlinks = 0;
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/sources/0')) return ++sourceReads < 3 ? route.fulfill({ headers, json: { source: task.sources[0] } }) : route.fulfill({ status: 403, headers, json: { error: 'Access revoked' } });
    if (path.endsWith('/conversations/reserve') || path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations')) { const body = route.request().postDataJSON() as { sessionId: string }; task = { ...task, revision: 2, conversations: [body.sessionId] }; return route.fulfill({ headers, json: { task } }); }
    if (path.endsWith('/unlink')) { unlinks += 1; task = { ...task, revision: 3, conversations: [] }; return route.fulfill({ headers, json: { ok: true } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { todoCommitCount: number }).todoCommitCount = 0;
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      if (data.type === 'dsh-office:commit-todo-chat') (window as unknown as { todoCommitCount: number }).todoCommitCount += 1;
    });
  });
  await page.getByRole('button', { name: 'Start conversation' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(unlinks).toBe(0);
  expect(await page.evaluate(() => (window as unknown as { todoCommitCount: number }).todoCommitCount)).toBe(0);
});

for (const origin of ['button', 'agent'] as const) test(`parentless campaign chooses an authorised property from ${origin}`, async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const id = '11111111-1111-4111-8111-111111111111';
  const task = { id, title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [{ type: 'marketing', id: 'campaign-1' }, { type: 'property', id: 'property-2' }], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let linked = 0;
  await page.route('**/api/crm/operations/property.catalogue.get', route => {
    const input = (route.request().postDataJSON() as { input: { id: string } }).input;
    const address = input.id === 'property-1' ? 'Coach House Yard, Johnstown' : 'Willow Park, Maynooth';
    return route.fulfill({ headers, json: { result: { property: { id: input.id, revision: 1, title: address, address, editor: null } } } });
  });
  await page.route('**/api/estate-agents/campaigns/campaign-1', route => route.fulfill({ headers, json: { campaign: { id: 'campaign-1', propertyId: 'property-1', revision: 1, version: 1, content: {} } } }));
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith(`/tasks/${id}`)) return route.fulfill({ headers, json: { task } });
    if (path.endsWith('/sources/0')) return route.fulfill({ headers, json: { source: task.sources[0] } });
    if (path.endsWith('/sources/1')) return route.fulfill({ headers, json: { source: task.sources[1] } });
    if (path.endsWith('/conversations/reserve') || path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations')) { linked += 1; return route.fulfill({ headers, json: { task } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('heading', { name: 'To-Do' })).toBeVisible();
  await page.evaluate(({ taskId }) => {
    window.parent.addEventListener('message', event => {
      const data = event.data as { type?: string; value?: { requestId: string; sessionId: string; propertyId?: string } };
      if (data.type === 'dsh-office:prepare-todo-chat' && data.value) {
        window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-prepared', ...data.value } }));
      }
      if (data.type === 'dsh-office:commit-todo-chat' && data.value) {
        (window as unknown as { preparedProperty: string }).preparedProperty = data.value.propertyId ?? '';
        window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-committed', ...data.value } }));
      }
      if (data.type === 'dsh-office:open-todo-chat' && data.value) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-chat-opened', ...data.value } }));
    });
    if (taskId) window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin: location.origin, data: { type: 'dsh-office:todo-prepare-request', taskId, requestId: crypto.randomUUID() } }));
  }, { taskId: origin === 'agent' ? id : '' });
  if (origin === 'button') await page.getByRole('button', { name: 'Start conversation' }).click();
  const choice = page.getByRole('dialog', { name: 'Choose property context' });
  await expect(choice).toBeVisible();
  await expect(choice.getByRole('combobox').locator('option')).toHaveText(['Coach House Yard, Johnstown', 'Willow Park, Maynooth']);
  await choice.getByRole('combobox').selectOption('property-1');
  await choice.getByRole('button', { name: 'Continue' }).click();
  await expect.poll(() => linked).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as unknown as { preparedProperty: string }).preparedProperty)).toBe('property-1');
  const boundProperty = await page.evaluate(() => (window as unknown as { preparedProperty: string }).preparedProperty);
  expect(boundProperty).toBe('property-1');
});

test('revoked campaign access cannot start an unbound conversation', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org', organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true } }));
  const id = '11111111-1111-4111-8111-111111111111';
  const task = { id, title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [{ type: 'marketing', id: 'campaign-1' }], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  const headers = { 'x-office-organisation': 'proof-org' };
  let sourceReads = 0; let linked = 0;
  await page.route('**/api/estate-agents/campaigns/campaign-1', route => route.fulfill({ headers, json: { campaign: { id: 'campaign-1', propertyId: 'property-1', revision: 1, version: 1, content: {} } } }));
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    if (path.endsWith('/sources/0')) return ++sourceReads === 1 ? route.fulfill({ headers, json: { source: task.sources[0] } }) : route.fulfill({ status: 403, headers, json: { error: 'Access revoked' } });
    if (path.endsWith('/conversations/reserve') || path.endsWith('/conversations/reserve/cancel')) return route.fulfill({ headers, json: { ok: true } });
    if (path.endsWith('/conversations')) { linked += 1; return route.fulfill({ headers, json: { task } }); }
    return route.fulfill({ status: 404, headers, json: { error: 'Not found' } });
  });
  await page.goto('/account-proof#todo');
  await page.getByRole('button', { name: 'Start conversation' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(sourceReads).toBe(2);
  expect(linked).toBe(0);
});
