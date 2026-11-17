import { expect, test, type Page } from '@playwright/test';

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

for (const mode of ['retry', 'discard'] as const) test(`account capture ${mode} requires an explicit decision after an uncertain result`, async ({ page }) => {
  const attempts: { title: string; key: string; sources: unknown }[] = [];
  let releaseFirst: (() => void) | undefined;
  await page.route('**/api/todo/tasks', async route => {
    const body = route.request().postDataJSON() as { title: string; sources: unknown };
    attempts.push({ title: body.title, key: route.request().headers()['idempotency-key'] ?? '', sources: body.sources });
    if (attempts.length === 1) { await new Promise<void>(resolve => { releaseFirst = resolve; }); return route.abort(); }
    return route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { task: { id: '11111111-1111-4111-8111-111111111111', title: body.title, notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: body.sources, conversations: [], archived: false, revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } } });
  });
  await page.goto('/todo-capture-proof');
  const dialog = page.getByRole('dialog', { name: 'Add to To-Do' });
  const input = dialog.getByRole('textbox', { name: 'To-do', exact: true });
  await dialog.getByRole('button', { name: 'Add to To-Do', exact: true }).click();
  await expect.poll(() => attempts.length).toBe(1);
  await expect(input).toBeDisabled();
  releaseFirst?.();
  await expect(dialog.getByRole('status')).toContainText('may already have been saved');
  await expect(input).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Review To-Do' })).toBeEnabled();
  await expireCreateLease(page);
  if (mode === 'discard') {
    await dialog.getByRole('button', { name: 'Discard unconfirmed attempt' }).click();
    await expect(input).toBeEnabled();
    await input.fill('Email vendor');
    await dialog.getByRole('button', { name: 'Add to To-Do', exact: true }).click();
  } else {
    await dialog.getByRole('button', { name: 'Retry same to-do' }).click();
  }
  await expect(dialog).toHaveCount(0);
  expect(attempts).toHaveLength(2);
  if (mode === 'retry') expect(attempts[1]).toEqual(attempts[0]);
  else {
    expect(attempts[1]?.title).toBe('Email vendor');
    expect(attempts[1]?.key).not.toBe(attempts[0]?.key);
    expect(attempts[1]?.sources).toEqual(attempts[0]?.sources);
  }
});
