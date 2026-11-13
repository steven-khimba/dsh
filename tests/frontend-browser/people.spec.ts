import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

test('record loading keeps navigation and the record structure available', async ({ page }) => {
  let releaseDetail: (() => void) | undefined;
  const detailResponse = new Promise<void>(resolve => { releaseDetail = resolve; });

  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') {
      await detailResponse;
      result = {
        record: { id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] } },
        linkedParties: [], archiveBlockedReason: null,
      };
    } else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('button', { name: 'All people' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'People record' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Contact details' })).toBeVisible();
  await expect(page.getByText('Retrieving the latest details…')).toBeVisible();
  releaseDetail?.();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
});

test('a record retry clears its scoped error after loading succeeds', async ({ page }) => {
  let allowDetail = false;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') {
      if (!allowDetail) { await route.fulfill({ status: 503, json: { error: 'CRM unavailable' } }).catch(() => undefined); return; }
      result = {
        record: { id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] } },
        linkedParties: [], archiveBlockedReason: null,
      };
    } else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('alert')).toContainText('CRM unavailable');
  allowDetail = true;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
});

test('directory changes hide stale records and ignore superseded responses', async ({ page }) => {
  let releasePeople: (() => void) | undefined;
  const peopleResponse = new Promise<void>(resolve => { releasePeople = resolve; });
  let peopleStarted: (() => void) | undefined;
  const peopleRequest = new Promise<void>(resolve => { peopleStarted = resolve; });

  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const body = route.request().postDataJSON() as { input: { query?: string; kind?: string } };
    if (operation === 'person.directory.list') {
      peopleStarted?.();
      await peopleResponse;
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [{
        id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] },
      }], nextCursor: null } } }).catch(() => undefined);
      return;
    }
    if (operation === 'party.directory.list' && body.input.query === 'unavailable') {
      await route.fulfill({ status: 503, json: { error: 'CRM unavailable' } });
      return;
    }
    if (operation === 'party.directory.list' && body.input.kind === 'organisation') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [{
        id: 'organisation-1', kind: 'organisation', revision: 1, name: 'Proof Estates', data: { legalName: 'Proof Estates', entityType: 'company', emails: [], telephones: [], addresses: [] },
      }], nextCursor: null } } });
      return;
    }
    throw new Error(`Unexpected CRM operation ${operation}`);
  });

  await page.goto('/account-proof#people');
  await peopleRequest;
  await page.getByRole('button', { name: 'Organisations', exact: true }).click();
  await expect(page.getByText('Proof Estates', { exact: true })).toBeVisible();
  releasePeople?.();
  await expect(page.getByText('Ada Lovelace', { exact: true })).toHaveCount(0);

  await page.getByLabel('Search organisations').fill('unavailable');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('Proof Estates', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('Proof Estates', { exact: true })).toHaveCount(0);
  await expect(page.getByText('No organisations match this search.')).toHaveCount(0);
});

test('privacy review ignores stale proposals and scopes confirmation keys to one proposal', async ({ page }) => {
  let releaseDelete: (() => void) | undefined;
  const deleteResponse = new Promise<void>(resolve => { releaseDelete = resolve; });
  let releaseFirstConfirm: (() => void) | undefined;
  const firstConfirmResponse = new Promise<void>(resolve => { releaseFirstConfirm = resolve; });
  let deleteStarted: (() => void) | undefined;
  const deleteRequest = new Promise<void>(resolve => { deleteStarted = resolve; });
  const confirmKeys: string[] = [];
  let confirmCount = 0;

  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const body = route.request().postDataJSON() as { input: Record<string, unknown>; idempotencyKey?: string };
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] } }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else if (operation === 'privacy_operation.propose') {
      if (body.input['operation'] === 'delete') { deleteStarted?.(); await deleteResponse; }
      result = { proposalId: `proposal-${String(body.input['operation'])}` };
    } else if (operation === 'privacy_operation.confirm') {
      confirmKeys.push(body.idempotencyKey ?? ''); confirmCount += 1;
      if (confirmCount === 1) await firstConfirmResponse;
      result = { operationId: `operation-${String(confirmCount)}`, status: 'completed', restrictions: [] };
    } else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByText('Privacy operations', { exact: true }).click();
  const operation = page.getByLabel('Operation');
  const reason = page.getByLabel('Reason for the audit record');
  await operation.selectOption('delete');
  await reason.fill('Delete request under review');
  await page.getByRole('button', { name: 'Review privacy operation' }).click();
  await deleteRequest;
  await operation.selectOption('export');
  await reason.fill('Current export request');
  releaseDelete?.();
  await expect(page.getByRole('button', { name: 'Review privacy operation' })).toBeEnabled();
  await expect(page.getByRole('button', { name: /Confirm delete record/i })).toHaveCount(0);

  await page.getByRole('button', { name: 'Review privacy operation' }).click();
  const confirmExport = page.getByRole('button', { name: 'Confirm export personal data' });
  await expect(confirmExport).toBeVisible();
  await confirmExport.click();
  await expect(operation).toBeDisabled();
  await expect(reason).toBeDisabled();
  releaseFirstConfirm?.();
  await expect(page.getByText('Privacy operation completed.')).toBeVisible();

  await operation.selectOption('anonymise');
  await reason.fill('Current anonymisation request');
  await page.getByRole('button', { name: 'Review privacy operation' }).click();
  await page.getByRole('button', { name: 'Confirm anonymise record' }).click();
  await expect.poll(() => confirmKeys.length).toBe(2);
  expect(confirmKeys[0]).not.toBe('');
  expect(confirmKeys[1]).not.toBe('');
  expect(confirmKeys[1]).not.toBe(confirmKeys[0]);
});

test('relationship edit uses a named icon while the end action remains visible', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] } }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'relationship.listFor') result = { records: [{
      relationship: { id: 'relationship-1', revision: 2, data: { fromPartyId: 'person-1', targetKind: 'property', targetId: 'property-1', role: 'owner', effectiveFrom: '2026-01-01', effectiveTo: null, capacity: null, authorityEvidenceDocumentIds: [], ownershipShareBasisPoints: 5000 } },
      party: { id: 'person-1', kind: 'person', name: 'Ada Lovelace' },
      target: { id: 'property-1', kind: 'property', name: '12 Main Street' },
    }] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  const edit = page.getByRole('button', { name: 'Edit relationship with 12 Main Street' });
  await expect(edit).toBeVisible();
  await expect(page.getByRole('button', { name: 'End', exact: true })).toBeVisible();
  await edit.click();
  await expect(page.getByRole('button', { name: 'Save relationship' })).toBeVisible();
});

test('a successful merge leaves the survivor ready for another search', async ({ page }) => {
  const survivor = { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] } };
  const duplicate = { id: 'person-2', kind: 'person', revision: 1, name: 'Ada Byron', data: { displayName: 'Ada Byron', emails: [], telephones: [], addresses: [] } };
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: survivor, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else if (operation === 'person.search') result = [duplicate];
    else if (operation === 'person.merge.propose') result = { proposalId: 'proposal-1', preview: { survivor: { displayName: 'Ada Lovelace' }, merged: { displayName: 'Ada Byron' } } };
    else if (operation === 'person.merge.confirm') result = { survivor };
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await page.getByText('Merge a duplicate person', { exact: true }).click();
  await page.getByLabel('Search for the duplicate person').fill('Ada');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('button', { name: 'Ada Byron' }).click();
  await page.getByLabel(/I have checked both records/).check();
  await page.getByRole('button', { name: 'Merge people' }).click();
  await expect(page.getByLabel('Search for the duplicate person')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeEnabled();
});
