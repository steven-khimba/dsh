import { expect, type Page } from '@playwright/test';
import { test } from './embedded-office.js';

async function expireCreateLease(page: Page) {
  await page.evaluate(() => {
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (!key?.startsWith('dsh.todo.create.v1.')) continue;
      const value = JSON.parse(sessionStorage.getItem(key) ?? '{}') as { leaseUntil?: number };
      value.leaseUntil = Date.now() - 1;
      sessionStorage.setItem(key, JSON.stringify(value));
    }
  });
}

test('an uncertain quick-add remains frozen until retried or explicitly discarded', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const attempts: { title: string; key: string }[] = [];
  const saved: Record<string, unknown>[] = [];
  let releaseFirst: (() => void) | undefined;
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks') && route.request().method() === 'GET') return route.fulfill({ headers, json: { tasks: saved, boardRevision: 1 } });
    if (path.endsWith('/tasks') && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { title: string };
      attempts.push({ title: body.title, key: route.request().headers()['idempotency-key'] ?? '' });
      if (attempts.length === 1) { await new Promise<void>(resolve => { releaseFirst = resolve; }); return route.abort(); }
      const task = { id: '11111111-1111-4111-8111-111111111111', title: body.title, notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
      saved.push(task);
      return route.fulfill({ headers, json: { task } });
    }
    return route.fulfill({ status: 404, headers });
  });
  await page.goto('/account-proof#todo');
  const input = page.getByLabel('New to-do');
  await expect(input).toHaveAttribute('autocomplete', 'off');
  await input.fill('Call the vendor');
  await page.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await expect.poll(() => attempts.length).toBe(1);
  await expect(input).toBeDisabled();
  await expect(page.getByRole('status').filter({ hasText: 'may already have been saved' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry same to-do' })).toHaveCount(0);
  releaseFirst?.();
  await expect(page.getByRole('status').filter({ hasText: 'may already have been saved' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry same to-do' })).toBeVisible();
  await expect(input).toBeDisabled();
  await expireCreateLease(page);
  await page.getByRole('button', { name: 'Retry same to-do' }).click();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[1]).toEqual(attempts[0]);
  await expect(page.getByRole('button', { name: 'Call the vendor', exact: true })).toBeVisible();
});

test('an unconfirmed quick-add requires explicit discard before a changed request', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const attempts: { title: string; key: string }[] = [];
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks') && route.request().method() === 'GET') return route.fulfill({ headers, json: { tasks: [], boardRevision: 1 } });
    if (path.endsWith('/tasks') && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { title: string };
      attempts.push({ title: body.title, key: route.request().headers()['idempotency-key'] ?? '' });
      if (attempts.length === 1) return route.abort();
      return route.fulfill({ headers, json: { task: { id: '11111111-1111-4111-8111-111111111111', title: body.title, notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } } });
    }
    return route.fulfill({ status: 404, headers });
  });
  await page.goto('/account-proof#todo');
  const input = page.getByLabel('New to-do');
  await input.fill('Call the vendor');
  await page.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'may already have been saved' })).toBeVisible();
  await expect(input).toBeDisabled();
  await expireCreateLease(page);
  await page.getByRole('button', { name: 'Discard unconfirmed attempt' }).click();
  await expect(input).toBeEnabled();
  await input.fill('Email the vendor');
  await page.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[1]?.title).toBe('Email the vendor');
  expect(attempts[1]?.key).not.toBe(attempts[0]?.key);
});

test('an uncertain quick-add reloads digest-only and requires discard before recreating', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const attempts: { title: string; key: string }[] = [];
  await page.route('**/api/todo/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/tasks') && route.request().method() === 'GET') return route.fulfill({ headers, json: { tasks: [], boardRevision: 1 } });
    if (path.endsWith('/tasks') && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { title: string };
      attempts.push({ title: body.title, key: route.request().headers()['idempotency-key'] ?? '' });
      if (attempts.length === 1) return route.abort();
      return route.fulfill({ headers, json: { task: { id: '11111111-1111-4111-8111-111111111111', title: body.title, notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } } });
    }
    return route.fulfill({ status: 404, headers });
  });
  await page.goto('/account-proof#todo');
  await page.getByLabel('New to-do').fill('Reload exactly');
  await page.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry same to-do' })).toBeVisible();
  await expireCreateLease(page);
  await page.reload();
  // The persisted receipt is digest-only: the title is not restored from
  // storage, so the exact title must be re-entered before retrying.
  await expect(page.getByLabel('New to-do')).toHaveValue('');
  await expect(page.getByLabel('New to-do')).toBeDisabled();
  const storedValues = await page.evaluate(() =>
    Object.keys(sessionStorage).filter(key => key.includes('todo')).map(key => sessionStorage.getItem(key) ?? '').join('|'));
  expect(storedValues).not.toContain('Reload exactly');
  // Without the stored title the exact payload cannot be reconstructed, so
  // the reloaded surface must discard the unconfirmed attempt first; the
  // replacement request then uses a fresh idempotency key.
  await page.getByRole('button', { name: 'Discard unconfirmed attempt' }).click();
  await page.getByLabel('New to-do').fill('Reload exactly');
  await page.getByRole('button', { name: 'Add to-do', exact: true }).click();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[1]?.title).toBe(attempts[0]?.title);
  expect(attempts[1]?.key).not.toBe(attempts[0]?.key);
});

test('archive view never exposes quick-add or stale active-task controls', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const task = (id: string, title: string, archived: boolean) => ({ id, title, notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived, revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });
  let releaseArchive: (() => void) | undefined;
  await page.route('**/api/todo/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (url.pathname.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (url.pathname.endsWith('/tasks') && route.request().method() === 'GET') {
      if (url.searchParams.get('archived') === 'true') {
        await new Promise<void>(resolve => { releaseArchive = resolve; });
        return route.fulfill({ headers, json: { tasks: [task('archived-1', 'Archived follow-up', true)], boardRevision: 2 } });
      }
      return route.fulfill({ headers, json: { tasks: [task('active-1', 'Active follow-up', false)], boardRevision: 1 } });
    }
    return route.fulfill({ status: 404, headers });
  });
  await page.goto('/account-proof#todo');
  await expect(page.getByRole('button', { name: 'Active follow-up', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Archive', exact: true }).first().click();
  await expect(page.getByLabel('New to-do')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Active follow-up', exact: true })).toHaveCount(0);
  releaseArchive?.();
  await expect(page.getByRole('button', { name: 'Archived follow-up', exact: true })).toBeVisible();
});
