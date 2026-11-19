import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('linked property work opens the exact item without losing the to-do draft', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test', name: 'Alex Morgan' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Oak & Field', role: 'owner' }], agencyExperience: true, modelConfigured: true,
  } }));
  const headers = { 'x-office-organisation': 'proof-org' };
  const source = { type: 'crm_task', id: 'target-1', parentId: 'property-1' };
  const docSource = { type: 'file', id: 'document-1', parentId: 'crm:property-1' };
  const task = { id: '11111111-1111-4111-8111-111111111111', title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [source, docSource], conversations: [], archived: false, revision: 1, createdAt: '2026-11-17T09:00:00.000Z', updatedAt: '2026-11-17T09:00:00.000Z' };
  await page.route('**/api/todo/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/preferences')) return route.fulfill({ headers, json: { proactive: true, view: 'board', timeZone: 'Europe/Dublin' } });
    if (path.endsWith('/recent')) return route.fulfill({ headers, json: { changes: [] } });
    if (path.endsWith('/sources/0')) return route.fulfill({ headers, json: { source } });
    if (path.endsWith('/sources/1')) return route.fulfill({ headers, json: { source: docSource } });
    if (path.endsWith('/tasks')) return route.fulfill({ headers, json: { tasks: [task], boardRevision: 1 } });
    return route.fulfill({ status: 404, headers });
  });
  let delaySecond = false;
  let releaseSecond: (() => void) | undefined;
  await page.route('**/api/crm/operations/record.get', async route => {
    if (delaySecond) {
      delaySecond = false;
      await new Promise<void>(resolve => { releaseSecond = resolve; });
    }
    return route.fulfill({ headers, json: { result: { id: 'target-1', kind: 'task', revision: 1, updatedAt: '2026-01-01', data: { title: 'Review the vendor documents', status: 'open', notes: 'Check the latest letter.' } } } });
  });
  await page.route('**/api/crm/operations/property.work.list', route => route.fulfill({ headers, json: { result: { items: [{ id: 'document-1', kind: 'document', revision: 1, updatedAt: '2026-01-01', data: { filename: 'Vendor letter.pdf' } }], next: null } } }));
  await page.goto('/account-proof#todo');
  await page.getByRole('button', { name: 'Follow up', exact: true }).click();
  await page.getByLabel('Notes').fill('Unsaved personal note');
  await page.getByRole('button', { name: 'Review the vendor documents', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Review the vendor documents' })).toBeVisible();
  await expect(page.getByText('Check the latest letter.')).toBeVisible();
  await page.getByRole('button', { name: 'Back to to-do' }).click();
  await expect(page.getByLabel('Notes')).toHaveValue('Unsaved personal note');
  delaySecond = true;
  await page.getByRole('button', { name: 'Review the vendor documents', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Opening linked item' })).toBeVisible();
  await expect.poll(() => releaseSecond !== undefined).toBe(true);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Follow up', exact: true }).click();
  releaseSecond?.();
  await expect(page.getByLabel('Notes')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Review the vendor documents' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review the vendor documents', exact: true })).toBeEnabled();
  await page.evaluate(() => { window.addEventListener('dsh-office:document-preview', event => { document.body.dataset['previewSource'] = JSON.stringify((event as CustomEvent<{ source: unknown }>).detail.source); }); });
  await page.getByRole('button', { name: 'Vendor letter.pdf', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.body.dataset['previewSource'])).toBe(JSON.stringify({ owner: 'crm', documentId: 'document-1' }));
});
