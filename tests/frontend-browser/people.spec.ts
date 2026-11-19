import { expect, type Page } from '@playwright/test';
import { test } from './embedded-office.js';

async function chooseRecordAction(page: Page, name: 'Archive person' | 'Merge a duplicate person' | 'Privacy and personal data') {
  await page.getByRole('button', { name, exact: true }).click();
  if (name === 'Archive person') {
    await page.locator('dialog[open]').getByRole('button', { name: 'Archive person', exact: true }).click();
  }
}

const editablePersonData = (displayName: string) => ({
  displayName,
  givenName: null,
  familyName: null,
  assignedStaffId: null,
  preferredChannel: null,
  emails: [],
  telephones: [],
  addresses: [],
  source: null,
  aliases: [],
  externalSourceIds: {},
  objections: [],
  processingPurposes: [],
  consentEvidenceDocumentIds: [],
});

test('record loading keeps navigation and the record structure available', async ({ page }) => {
  let releaseDetail: (() => void) | undefined;
  const detailResponse = new Promise<void>(resolve => { releaseDetail = resolve; });
  const operations: string[] = [];
  let historyCalls = 0;
  let sharedNoteCreated = false;

  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/staff', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: {
    staff: [{ id: 'staff-1', name: 'Ada Reviewer', email: 'reviewer@example.test', phone: null, roles: ['member'] }],
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    operations.push(operation);
    let result: unknown;
    if (operation === 'party.detail.get') {
      await detailResponse;
      result = {
        record: { id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') },
        linkedParties: [], archiveBlockedReason: null,
      };
    } else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'record.history') {
      historyCalls += 1;
      result = { events: [
        ...(sharedNoteCreated ? [{ id: 'history-2', source: 'history', action: 'shared_note_created', kind: 'person', recordId: 'person-1', actor: 'staff-1', at: '2026-11-14T09:31:00.000Z', details: {} }] : []),
        { id: 'history-1', source: 'history', action: 'updated', kind: 'person', recordId: 'person-1', actor: 'staff-1', at: '2026-11-14T09:30:00.000Z', details: { changes: [{ field: 'preferredChannel', before: null, after: 'email' }, { field: 'displayName', redacted: true }] } },
      ], next: null };
    }
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  expect(await page.evaluate(() => window.innerWidth)).toBe(page.viewportSize()?.width);
  await expect(page.getByRole('button', { name: 'All people' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'All people' })).toHaveAttribute('data-icon', 'left');
  await expect(page.getByRole('heading', { name: 'People record' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Contact details' })).toHaveCount(1);
  await expect(page.getByText('Retrieving the latest details…')).toBeVisible();
  releaseDetail?.();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await expect.poll(() => operations.includes('role.badges')).toBe(true);
  expect(operations.every(operation => ['party.detail.get', 'role.badges', 'relationship.listFor', 'party.activity.list'].includes(operation))).toBe(true);
  await expect(page.getByText('No current property roles.')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Connected records' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recent context' })).toBeVisible();
  await expect(page.getByText('Preferred contact', { exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Relationships', exact: true }).click();
  await expect.poll(() => operations.includes('relationship.listFor')).toBe(true);
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await expect.poll(() => operations.includes('party.activity.list')).toBe(true);
  await expect(page.getByRole('tabpanel', { name: 'Activity' })).toBeVisible();
  await expect(page.getByRole('tabpanel', { name: 'Overview' })).toBeHidden();
  await expect(page.getByRole('tabpanel', { name: 'Relationships' })).toBeHidden();
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await expect.poll(() => operations.includes('record.history')).toBe(true);
  const history = page.getByRole('tabpanel', { name: 'History' });
  await expect(history.getByText('Updated')).toBeVisible();
  await expect(history.getByText('Preferred channel')).toBeVisible();
  await expect(history.getByText('empty → email')).toBeVisible();
  await expect(history.getByText('Changed — value hidden for privacy')).toBeVisible();
  await expect(history.getByText('Recorded by Ada Reviewer')).toBeVisible();
  const callsBeforeReactivation = historyCalls;
  sharedNoteCreated = true;
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await page.getByRole('tab', { name: 'History', exact: true }).click();
  await expect.poll(() => historyCalls).toBeGreaterThan(callsBeforeReactivation);
  await expect(history.getByText('Shared note created')).toBeVisible();
  await page.screenshot({ path: '/tmp/dsh-people-history.png', fullPage: true });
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
        record: { id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') },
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

test('a mutation response for another People record is never adopted under the open route', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    if (operation === 'party.detail.get') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: {
        record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') },
        linkedParties: [], archiveBlockedReason: null,
      } } });
      return;
    }
    if (operation === 'role.badges') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: [] } });
      return;
    }
    if (operation === 'person.archive') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: {
        id: 'person-2', kind: 'person', revision: 5, name: 'Grace Hopper', archivedAt: '2026-11-13T12:00:00.000Z',
        data: editablePersonData('Grace Hopper'),
      } } });
      return;
    }
    if (operation === 'party.activity.list') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { activities: [] } } }); return; }
    if (operation === 'relationship.listFor') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }).catch(() => undefined); return; }
    throw new Error(`Unexpected CRM operation ${operation}`);
  });
  page.on('dialog', dialog => { dialog.accept().catch(() => undefined); });

  await page.goto('/account-proof#people/proof-org/person-1');
  await chooseRecordAction(page, 'Archive person');
  await expect(page.getByRole('alert')).toContainText('different or older People record');
  await expect(page.getByRole('heading', { name: 'Grace Hopper' })).toHaveCount(0);
});

test('a committed edit followed by a failed detail refresh offers a record retry', async ({ page }) => {
  let saved = false;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/staff', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { staff: [] } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    if (operation === 'party.detail.get') {
      if (saved) { await route.fulfill({ status: 503, json: { error: 'CRM refresh unavailable' } }); return; }
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: {
        record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') },
        linkedParties: [], archiveBlockedReason: null,
      } } });
      return;
    }
    if (operation === 'role.badges') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: [] } }); return; }
    if (operation === 'person.consentEvidence.list') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { documents: [] } } }); return; }
    if (operation === 'person.update') {
      saved = true;
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: {
        id: 'person-1', kind: 'person', revision: 5, name: 'Ada Byron', data: editablePersonData('Ada Byron'),
      } } });
      return;
    }
    if (operation === 'party.activity.list') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { activities: [] } } }); return; }
    if (operation === 'relationship.listFor') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }).catch(() => undefined); return; }
    throw new Error(`Unexpected CRM operation ${operation}`);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await page.getByRole('button', { name: 'Edit person' }).click();
  await page.getByLabel('Display name').fill('Ada Byron');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('alert')).toContainText('CRM refresh unavailable');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.getByText('Retrieving the latest details…')).toHaveCount(0);
});

test('an access-denied pagination response clears the retained People directory', async ({ page }) => {
  let accessRevoked = true;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/person.directory.list', async route => {
    const body = route.request().postDataJSON() as { input: { after?: string } };
    if (body.input.after && accessRevoked) { await route.fulfill({ status: 403, json: { error: 'People access was revoked' } }); return; }
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [{
      id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] },
    }], nextCursor: 'next-page' } } });
  });

  await page.goto('/account-proof#people');
  await expect(page.getByText('Ada Lovelace', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.getByRole('alert')).toContainText('People access was revoked');
  await expect(page.getByText('Ada Lovelace', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  accessRevoked = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Ada Lovelace', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('an initial People directory failure can retry the same search scope', async ({ page }) => {
  let reads = 0;
  let available = false;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/person.directory.list', async route => {
    reads += 1;
    if (!available) { await route.fulfill({ status: 503, json: { error: 'CRM directory unavailable' } }); return; }
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [{
      id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] },
    }] } } });
  });

  await page.goto('/account-proof#people');
  await expect(page.getByRole('alert')).toContainText('CRM directory unavailable');
  const failedReads = reads;
  available = true;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Ada Lovelace', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(reads).toBeGreaterThan(failedReads);
});

test('returning to a retained directory resumes an interrupted pagination read', async ({ page }) => {
  let releaseFirstPage: (() => void) | undefined;
  const firstPageResponse = new Promise<void>(resolve => { releaseFirstPage = resolve; });
  let firstPageStarted: (() => void) | undefined;
  const firstPageRequest = new Promise<void>(resolve => { firstPageStarted = resolve; });
  let paginationReads = 0;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const body = route.request().postDataJSON() as { input: { after?: string } };
    if (operation === 'person.directory.list') {
      if (!body.input.after) {
        await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [{
          id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] },
        }], nextCursor: 'next-page' } } });
        return;
      }
      paginationReads += 1;
      if (paginationReads === 1) {
        firstPageStarted?.();
        await firstPageResponse;
        await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }).catch(() => undefined);
        return;
      }
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [{
        id: 'person-2', kind: 'person', revision: 1, name: 'Grace Hopper', data: { displayName: 'Grace Hopper', emails: [], telephones: [], addresses: [] },
      }] } } });
      return;
    }
    if (operation === 'party.detail.get') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: {
        record: { id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') },
        linkedParties: [], archiveBlockedReason: null,
      } } });
      return;
    }
    if (operation === 'role.badges') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: [] } });
      return;
    }
    if (operation === 'party.activity.list') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { activities: [] } } }); return; }
    if (operation === 'relationship.listFor') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }).catch(() => undefined); return; }
    throw new Error(`Unexpected CRM operation ${operation}`);
  });

  await page.goto('/account-proof#people');
  await expect(page.getByText('Ada Lovelace', { exact: true })).toBeVisible();
  await page.getByLabel('Search People').fill('retained search draft');
  await page.getByRole('button', { name: 'Load more' }).click();
  await firstPageRequest;
  await page.getByRole('link', { name: /Ada Lovelace/u }).click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByRole('button', { name: 'All people' }).click();
  await expect(page.getByText('Ada Lovelace', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Search People')).toHaveValue('retained search draft');
  await expect(page.getByText('Grace Hopper', { exact: true })).toBeVisible();
  expect(paginationReads).toBe(2);
  releaseFirstPage?.();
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
    if (operation === 'relationship.listFor') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }).catch(() => undefined); return; }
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

test('returning from a record preserves the People directory state without refetching it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let directoryReads = 0;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    if (operation === 'person.directory.list') {
      directoryReads += 1;
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [{
        id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] },
      }], nextCursor: null } } });
      return;
    }
    if (operation === 'party.detail.get') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: {
        record: { id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') },
        linkedParties: [], archiveBlockedReason: null,
      } } });
      return;
    }
    if (operation === 'role.badges') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: [] } });
      return;
    }
    if (operation === 'party.activity.list') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { activities: [] } } }); return; }
    if (operation === 'relationship.listFor') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }).catch(() => undefined); return; }
    throw new Error(`Unexpected CRM operation ${operation}`);
  });

  await page.goto('/account-proof#people');
  await expect(page.getByText('Ada Lovelace', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add person' })).toHaveAttribute('data-icon', 'add');
  await expect(page.getByRole('button', { name: 'Show archived people' })).toHaveAttribute('data-icon', 'archive');
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toHaveAttribute('data-icon', 'search');
  const controls = await page.locator('.people-directory-search, .people-directory-toolbar > .ghost-icon-button').all();
  const boxes = await Promise.all(controls.map(control => control.boundingBox()));
  expect(boxes).toHaveLength(3);
  for (const box of boxes) {
    expect(box).not.toBeNull();
    expect(box!.y + box!.height / 2).toBeCloseTo(boxes[0]!.y + boxes[0]!.height / 2, 0);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  const initialDirectoryReads = directoryReads;
  await page.getByLabel('Search people').fill('Ada');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect.poll(() => directoryReads).toBe(initialDirectoryReads + 1);
  const searchedDirectoryReads = directoryReads;
  await page.getByRole('link', { name: /Ada Lovelace/ }).click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByRole('button', { name: 'All people' }).click();
  await expect(page.getByLabel('Search people')).toHaveValue('Ada');
  expect(directoryReads).toBe(searchedDirectoryReads);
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
  let redacted = false;
  let directoryReads = 0;

  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const body = route.request().postDataJSON() as { input: Record<string, unknown>; idempotencyKey?: string };
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'person.directory.list') {
      directoryReads += 1;
      result = { records: redacted ? [] : [{ id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: { displayName: 'Ada Lovelace', emails: [], telephones: [], addresses: [] } }] };
    } else if (operation === 'party.detail.get') {
      if (redacted) { await route.fulfill({ status: 404, json: { error: 'People record no longer exists.' } }); return; }
      result = { record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') }, linkedParties: [], archiveBlockedReason: null };
    }
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else if (operation === 'privacy_operation.propose') {
      if (body.input['operation'] === 'delete') { deleteStarted?.(); await deleteResponse; }
      result = { proposalId: `proposal-${String(body.input['operation'])}` };
    } else if (operation === 'privacy_operation.confirm') {
      confirmKeys.push(body.idempotencyKey ?? ''); confirmCount += 1;
      if (confirmCount === 1) await firstConfirmResponse;
      if (confirmCount === 2) redacted = true;
      result = { operationId: `operation-${String(confirmCount)}`, status: 'completed', restrictions: [] };
    } else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people');
  await expect(page.getByText('Ada Lovelace', { exact: true })).toBeVisible();
  const initialDirectoryReads = directoryReads;
  await page.getByRole('link', { name: /Ada Lovelace/u }).click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await chooseRecordAction(page, 'Privacy and personal data');
  const moreActions = page.getByRole('dialog', { name: 'Privacy and personal data' });
  await expect(moreActions.getByRole('heading', { name: 'Privacy operations' })).toBeVisible();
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
  await moreActions.getByRole('button', { name: 'Close Privacy and personal data' }).click();
  await chooseRecordAction(page, 'Privacy and personal data');
  await expect(operation).toBeDisabled();
  releaseFirstConfirm?.();
  await expect(page.getByText('Privacy operation completed.')).toBeVisible();

  await page.getByRole('button', { name: 'Done' }).click();
  await chooseRecordAction(page, 'Privacy and personal data');
  await operation.selectOption('anonymise');
  await reason.fill('Current anonymisation request');
  await page.getByRole('button', { name: 'Review privacy operation' }).click();
  await page.getByRole('button', { name: 'Confirm anonymise record' }).click();
  await expect.poll(() => confirmKeys.length).toBe(2);
  expect(confirmKeys[0]).not.toBe('');
  expect(confirmKeys[1]).not.toBe('');
  expect(confirmKeys[1]).not.toBe(confirmKeys[0]);
  await expect(page.getByText('Privacy operation completed.')).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Ada Lovelace', { exact: true })).toHaveCount(0);
  await expect.poll(() => directoryReads).toBeGreaterThan(initialDirectoryReads);
  await expect(page.getByText('Ada Lovelace', { exact: true })).toHaveCount(0);
});

test('relationship edit uses a named icon while the end action remains visible', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'relationship.listFor') result = { records: [{
      relationship: { id: 'relationship-1', revision: 2, data: { fromPartyId: 'person-1', targetKind: 'property', targetId: 'property-1', role: 'owner', effectiveFrom: '2026-01-01', effectiveTo: null, capacity: null, authorityEvidenceDocumentIds: [], ownershipShareBasisPoints: 5000 } },
      party: { id: 'person-1', kind: 'person', name: 'Ada Lovelace' },
      target: { id: 'property-1', kind: 'property', name: '12 Main Street' },
    }] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else if (operation.startsWith('property.')) result = {};
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  const preview = page.getByRole('tabpanel', { name: 'Overview' });
  await expect(preview.getByRole('link', { name: '12 Main Street' })).toHaveAttribute('href', '#properties/proof-org/property-1');
  await expect(preview.getByText('Owner', { exact: true })).toBeVisible();
  await preview.getByRole('link', { name: '12 Main Street' }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#properties/proof-org/property-1');
  await page.goto('/account-proof#people/proof-org/person-1');
  await page.getByRole('tab', { name: 'Relationships', exact: true }).click();
  const edit = page.getByRole('button', { name: 'Edit relationship with 12 Main Street' });
  await expect(edit).toBeVisible();
  await expect(page.getByRole('button', { name: 'End', exact: true })).toBeVisible();
  await edit.click();
  await expect(page.getByRole('button', { name: 'Save relationship' })).toBeVisible();
  await page.getByLabel('Capacity or context').fill('Power of attorney');
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await page.getByRole('tab', { name: 'Relationships', exact: true }).click();
  await expect(page.getByLabel('Capacity or context')).toHaveValue('Power of attorney');
});

test('retained People sections retry failed reads without losing mutation drafts', async ({ page }) => {
  let roleReads = 0; let relationshipReads = 0; let activityReads = 0;
  let rolesAvailable = false; let relationshipsAvailable = false; let activityAvailable = false;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'role.badges') {
      roleReads += 1;
      if (!rolesAvailable) { await route.fulfill({ status: 503, json: { error: 'Contact roles unavailable' } }); return; }
      result = ['landlord'];
    } else if (operation === 'relationship.listFor') {
      relationshipReads += 1;
      if (!relationshipsAvailable) { await route.fulfill({ status: 503, json: { error: 'Relationships unavailable' } }); return; }
      result = { records: [] };
    } else if (operation === 'property.catalogue.list') result = { properties: [{ id: 'property-2', address: '24 Oak Street' }] };
    else if (operation === 'party.activity.list') {
      activityReads += 1;
      if (!activityAvailable) { await route.fulfill({ status: 503, json: { error: 'Shared activity unavailable' } }); return; }
      result = { activities: [{ id: 'activity-1', type: 'saved_note', summary: 'Recovered shared activity', createdAt: '2026-11-13T12:00:00.000Z' }] };
    } else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();

  const contactRoles = page.locator('.people-record-header');
  await expect(contactRoles.getByRole('alert')).toContainText('Contact roles unavailable');
  await expect(contactRoles.getByText('No current property roles.')).toHaveCount(0);
  const failedRoleReads = roleReads;
  rolesAvailable = true;
  await contactRoles.getByRole('button', { name: 'Try again' }).click();
  await expect(contactRoles.getByLabel('Current roles')).toContainText('Landlord');
  expect(roleReads).toBeGreaterThan(failedRoleReads);

  const relationshipPreview = page.getByRole('tabpanel', { name: 'Overview' }).locator('.people-relationship-summary');
  await expect(relationshipPreview.getByRole('alert')).toContainText('Relationships unavailable');
  relationshipsAvailable = true;
  await relationshipPreview.getByRole('button', { name: 'Try again' }).click();
  await expect(relationshipPreview.getByText('No connected properties or people yet.')).toBeVisible();
  relationshipsAvailable = false;

  await page.getByRole('tab', { name: 'Relationships', exact: true }).click();
  const relationships = page.getByRole('tabpanel', { name: 'Relationships' });
  await expect(relationships.getByRole('alert')).toContainText('Relationships unavailable');
  await expect(relationships.getByText('No relationships are recorded yet.')).toHaveCount(0);
  await relationships.getByRole('button', { name: 'Add relationship' }).click();
  await relationships.getByLabel('Search').fill('Oak');
  await relationships.getByRole('button', { name: 'Search', exact: true }).click();
  await relationships.getByRole('button', { name: '24 Oak Street' }).click();
  await relationships.getByLabel('Capacity or context').fill('Draft authority');
  await page.getByRole('tab', { name: 'Overview', exact: true }).click();
  await expect(relationships).toBeHidden();
  await page.getByRole('tab', { name: 'Relationships', exact: true }).click();
  await expect(relationships).toBeVisible();
  await expect(relationships.getByLabel('Capacity or context')).toHaveValue('Draft authority');
  const failedRelationshipReads = relationshipReads;
  relationshipsAvailable = true;
  await relationships.getByRole('button', { name: 'Try again' }).click();
  await expect(relationships.getByText('No relationships are recorded yet.')).toBeVisible();
  await expect(relationships.getByLabel('Capacity or context')).toHaveValue('Draft authority');
  expect(relationshipReads).toBeGreaterThan(failedRelationshipReads);

  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  const activity = page.getByRole('tabpanel', { name: 'Activity' });
  await expect(activity.getByRole('alert')).toContainText('Shared activity unavailable');
  await expect(activity.getByText('No shared notes or activity yet.')).toHaveCount(0);
  await activity.getByLabel('Add a note to the shared record').fill('Unsaved note draft');
  await page.getByRole('tab', { name: 'Relationships', exact: true }).click();
  await expect(activity).toBeHidden();
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  await expect(activity).toBeVisible();
  await expect(activity.getByLabel('Add a note to the shared record')).toHaveValue('Unsaved note draft');
  const failedActivityReads = activityReads;
  activityAvailable = true;
  await activity.getByRole('button', { name: 'Try again' }).click();
  await expect(activity.getByText('Recovered shared activity')).toBeVisible();
  await expect(activity.getByLabel('Add a note to the shared record')).toHaveValue('Unsaved note draft');
  expect(activityReads).toBeGreaterThan(failedActivityReads);
});

test('an activity refresh after saving a note retries page one and replaces stale activity', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let noteSaved = false; let refreshFailed = false; const activityAfters: (string | undefined)[] = [];
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/staff', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { staff: [{ id: 'staff-1', name: 'Grace Hopper', email: 'grace@example.test', phone: null, roles: ['member'] }] } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const body = route.request().postDataJSON() as { input: { after?: string } };
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'role.badges') result = [];
    else if (operation === 'party.note.create') { noteSaved = true; result = {}; }
    else if (operation === 'party.activity.list') {
      activityAfters.push(body.input.after);
      if (noteSaved && !refreshFailed) { refreshFailed = true; await route.fulfill({ status: 503, json: { error: 'Activity refresh unavailable' } }); return; }
      result = noteSaved
        ? { activities: [{ id: 'new-note', type: 'saved_note', summary: 'Newly saved note', createdAt: '2026-11-13T13:00:00.000Z' }] }
        : { activities: [{ id: 'old-note', type: 'saved_note', summary: 'Old first-page note', createdAt: '2026-11-13T12:00:00.000Z', createdBy: 'staff-1' }], next: 'old-next-page' };
    } else if (operation === 'relationship.listFor') result = { records: [] };
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  const activity = page.getByRole('tabpanel', { name: 'Activity' });
  await expect(activity.getByText('Old first-page note')).toBeVisible();
  const touchpoint = activity.locator('.people-touchpoints details').first();
  await expect(touchpoint).not.toHaveAttribute('open');
  await touchpoint.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(touchpoint).toHaveAttribute('open', '');
  await expect(activity.getByText('Recorded by Grace Hopper')).toBeVisible();
  await page.screenshot({ path: '/tmp/dsh-people-touchpoints.png', fullPage: true });
  await page.keyboard.press('Enter');
  await expect(touchpoint).not.toHaveAttribute('open');
  await activity.getByLabel('Add a note to the shared record').fill('Newly saved note');
  await activity.getByRole('button', { name: 'Save to shared record' }).click();
  await expect(activity.getByRole('alert')).toContainText('Activity refresh unavailable');
  await activity.getByRole('button', { name: 'Try again' }).click();
  await expect(activity.getByText('Newly saved note')).toBeVisible();
  await expect(activity.getByText('Old first-page note')).toHaveCount(0);
  expect(activityAfters).toEqual([undefined, undefined, undefined]);
});

test('relationship and activity pagination retries reuse the failed page cursor', async ({ page }) => {
  const relationshipAfters: (string | undefined)[] = []; const activityAfters: (string | undefined)[] = [];
  let relationshipPageRequests = 0; let activityPageRequests = 0;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const body = route.request().postDataJSON() as { input: { after?: string } };
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'role.badges') result = [];
    else if (operation === 'relationship.listFor') {
      relationshipAfters.push(body.input.after);
      if (!body.input.after) result = { records: [{
        relationship: { id: 'relationship-1', revision: 1, data: { fromPartyId: 'person-1', targetKind: 'property', targetId: 'property-1', role: 'owner', effectiveFrom: null, effectiveTo: null, capacity: null, authorityEvidenceDocumentIds: [], ownershipShareBasisPoints: null } },
        party: { id: 'person-1', kind: 'person', name: 'Ada Lovelace' }, target: { id: 'property-1', kind: 'property', name: 'First property' },
      }], nextCursor: 'relationship-next' };
      else if (++relationshipPageRequests === 1) { await route.fulfill({ status: 503, json: { error: 'Relationship page unavailable' } }); return; }
      else result = { records: [{
        relationship: { id: 'relationship-2', revision: 1, data: { fromPartyId: 'person-1', targetKind: 'property', targetId: 'property-2', role: 'landlord', effectiveFrom: null, effectiveTo: null, capacity: null, authorityEvidenceDocumentIds: [], ownershipShareBasisPoints: null } },
        party: { id: 'person-1', kind: 'person', name: 'Ada Lovelace' }, target: { id: 'property-2', kind: 'property', name: 'Second property' },
      }] };
    } else if (operation === 'party.activity.list') {
      activityAfters.push(body.input.after);
      if (!body.input.after) result = { activities: [{ id: 'activity-1', type: 'saved_note', summary: 'Newest activity', createdAt: '2026-11-13T13:00:00.000Z' }], next: 'activity-next' };
      else if (++activityPageRequests === 1) { await route.fulfill({ status: 503, json: { error: 'Activity page unavailable' } }); return; }
      else result = { activities: [{ id: 'activity-2', type: 'saved_note', summary: 'Older activity', createdAt: '2026-11-12T13:00:00.000Z' }] };
    } else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await page.getByRole('tab', { name: 'Relationships', exact: true }).click();
  const relationships = page.getByRole('tabpanel', { name: 'Relationships' });
  await expect(relationships.getByRole('link', { name: 'First property', exact: true })).toBeVisible();
  await relationships.getByRole('button', { name: 'Load more relationships' }).click();
  await expect(relationships.getByRole('alert')).toContainText('Relationship page unavailable');
  await relationships.getByRole('button', { name: 'Try again' }).click();
  await expect(relationships.getByRole('link', { name: 'Second property', exact: true })).toBeVisible();
  expect(relationshipAfters.filter(after => after !== undefined)).toEqual(['relationship-next', 'relationship-next']);

  await page.getByRole('tab', { name: 'Activity', exact: true }).click();
  const activity = page.getByRole('tabpanel', { name: 'Activity' });
  await expect(activity.getByText('Newest activity')).toBeVisible();
  await activity.getByRole('button', { name: 'Load earlier activity' }).click();
  await expect(activity.getByRole('alert')).toContainText('Activity page unavailable');
  await activity.getByRole('button', { name: 'Try again' }).click();
  await expect(activity.getByText('Older activity')).toBeVisible();
  expect(activityAfters.filter(after => after !== undefined)).toEqual(['activity-next', 'activity-next']);
});

test('a successful merge leaves the survivor ready for another search', async ({ page }) => {
  const survivor = { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') };
  const duplicate = { id: 'person-2', kind: 'person', revision: 1, name: 'Ada Byron', data: editablePersonData('Ada Byron') };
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
  await chooseRecordAction(page, 'Merge a duplicate person');
  await expect(page.getByRole('dialog', { name: 'Merge a duplicate person' })).toBeVisible();
  await page.getByLabel('Search for the duplicate person').fill('Ada');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('button', { name: 'Ada Byron' }).click();
  await page.getByLabel(/I have checked both records/).check();
  await page.getByRole('button', { name: 'Merge people' }).click();
  await expect(page.getByLabel('Search for the duplicate person')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeEnabled();
});

test('the flat People record stays usable without horizontal overflow at phone and desktop widths', async ({ page, browserName }) => {
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    if (operation === 'party.detail.get') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: {
        record: { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: {
          ...editablePersonData('Ada Lovelace'), givenName: 'Ada', familyName: 'Lovelace', preferredChannel: 'email', source: 'Website enquiry',
          emails: [{ value: 'ada@example.test', label: 'Work', preferred: true, provenance: null }],
          telephones: [{ value: '+353 1 555 0100', label: 'Mobile', preferred: true, provenance: null }],
          addresses: [{ lines: ['12 Merrion Square'], localityOrTownland: null, townOrCity: 'Dublin', countyOrRegion: 'Dublin', postalCode: 'D02', countryCode: 'IE' }],
        } },
        linkedParties: [], archiveBlockedReason: null,
      } } });
      return;
    }
    if (operation === 'role.badges') {
      await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: ['vendor', 'landlord'] } });
      return;
    }
    if (operation === 'party.activity.list') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { activities: [{ id: 'activity-1', type: 'saved_note', summary: 'Looking for a three-bedroom home near the city.', createdAt: '2026-11-13T12:00:00.000Z' }] } } }); return; }
    if (operation === 'relationship.listFor') { await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result: { records: [] } } }).catch(() => undefined); return; }
    throw new Error(`Unexpected CRM operation ${operation}`);
  });

  for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    await page.goto('/account-proof#people/proof-org/person-1');
    await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
    await expect(page.getByRole('tablist', { name: 'People record sections' })).toBeVisible();
    for (const name of ['Overview', 'Relationships', 'Activity']) {
      const tab = page.getByRole('tab', { name, exact: true });
      await expect(tab).toBeVisible();
      expect(await tab.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.height >= 44;
      })).toBe(true);
    }
    await expect(page.getByRole('tab', { name: 'History', exact: true })).toBeVisible();
    const overview = page.getByRole('tabpanel', { name: 'Overview' });
    await expect(overview.getByRole('heading', { name: 'Contact details' })).toHaveCount(1);
    await expect(page.getByText('Landlord', { exact: true })).toBeVisible();
    await expect(overview.getByRole('heading', { name: 'Connected records' })).toBeVisible();
    await expect(overview.getByRole('heading', { name: 'Recent context' })).toBeVisible();
    await expect(overview.getByText('Preferred contact', { exact: true })).toBeVisible();
    await expect(overview.getByText('Email', { exact: true }).last()).toBeVisible();
    await expect(overview.getByText('Record details', { exact: true })).toBeVisible();
    await expect(page.locator('[role="tabpanel"] .panel .panel')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const summaryBounds = await overview.locator('.people-summary').boundingBox();
    const contextBounds = await overview.locator('.people-record-context').boundingBox();
    expect(summaryBounds).not.toBeNull();
    expect(contextBounds).not.toBeNull();
    expect(contextBounds!.y).toBeGreaterThanOrEqual(summaryBounds!.y + summaryBounds!.height);
    if (viewport.width <= 720) {
      const propertyBounds = await overview.locator('.people-property-context').boundingBox();
      const recentBounds = await overview.locator('.people-recent-context').boundingBox();
      expect(propertyBounds).not.toBeNull();
      expect(recentBounds).not.toBeNull();
      expect(recentBounds!.y).toBeGreaterThanOrEqual(propertyBounds!.y + propertyBounds!.height);
    }

    const manage = page.getByRole('button', { name: 'Privacy and personal data', exact: true });
    await manage.focus();
    await manage.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Privacy and personal data' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Privacy and personal data' })).toBeFocused();
    const close = dialog.getByRole('button', { name: 'Close Privacy and personal data' });
    await expect(close).not.toBeFocused();
    await expect(close.locator('.ghost-icon-button__tooltip')).not.toBeVisible();
    const bounds = await dialog.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
    // WebKit's default macOS setting uses Option-Tab to include buttons.
    await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(manage).toBeFocused();

    if (viewport.width === 390) await page.screenshot({ path: '/tmp/people-redesign-mobile.png', fullPage: true });
    if (viewport.width === 1440) await page.screenshot({ path: '/tmp/people-redesign-desktop.png', fullPage: true });
  }
});

test('People overview exposes preferred contact actions and copies the record link', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: {
      id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: {
        ...editablePersonData('Ada Lovelace'), givenName: 'Augusta Ada', familyName: 'Lovelace',
        emails: [{ value: 'old@example.test', label: null, preferred: false, provenance: null }, { value: 'ada@example.test', label: null, preferred: true, provenance: null }],
        telephones: [{ value: '+353 1 555 0100', label: null, preferred: true, provenance: null }],
      },
    }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'role.badges') result = ['seller'];
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });
  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Email', exact: true })).toHaveAttribute('href', 'mailto:ada@example.test');
  await expect(page.getByRole('link', { name: 'Call', exact: true })).toHaveAttribute('href', 'tel:+35315550100');
  const roles = page.getByLabel('Current roles');
  await expect(roles).toBeVisible();
  const roleBox = await roles.boundingBox();
  const editBox = await page.getByRole('button', { name: 'Edit person' }).boundingBox();
  expect(roleBox).not.toBeNull();
  expect(editBox).not.toBeNull();
  expect(Math.abs((roleBox!.y + roleBox!.height / 2) - (editBox!.y + editBox!.height / 2))).toBeLessThan(2);
  expect(editBox!.x + editBox!.width).toBeLessThanOrEqual(320);
  await expect(page.getByText('Augusta Ada Lovelace', { exact: true })).toBeVisible();
  const addConnectionBox = await page.getByRole('button', { name: 'Add a connection' }).boundingBox();
  expect(addConnectionBox).not.toBeNull();
  expect(addConnectionBox!.height).toBeGreaterThanOrEqual(44);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { (window as unknown as { copiedLink: string }).copiedLink = value; } } });
  });
  await page.getByText('Record details', { exact: true }).click();
  const copyLink = page.getByRole('button', { name: 'Copy link' });
  const copyLinkBox = await copyLink.boundingBox();
  expect(copyLinkBox).not.toBeNull();
  expect(copyLinkBox!.height).toBeGreaterThanOrEqual(44);
  await copyLink.click();
  await expect(page.getByText('Link copied.')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { copiedLink: string }).copiedLink)).toContain('/account#people/proof-org/person-1');
  await expect(page.getByRole('button', { name: 'Edit person' })).toHaveAttribute('data-icon', 'edit');
  await expect(page.getByRole('button', { name: 'More actions' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Record administration' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Archive person' })).toHaveText('Archive');
  await expect(page.getByRole('button', { name: 'Merge a duplicate person' })).toHaveText('Review merge');
  await expect(page.getByRole('button', { name: 'Privacy and personal data' })).toHaveText('Open privacy tools');
});

test('blocked archive explains the reason only when archive is selected', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  let archiveCalls = 0;
  const reason = 'End this person’s link to the active property before archiving them.';
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown = {};
    if (operation === 'party.detail.get') result = { record: { id: 'person-1', kind: 'person', revision: 1, name: 'Ada Lovelace', data: editablePersonData('Ada Lovelace') }, linkedParties: [], archiveBlockedReason: reason };
    else if (operation === 'role.badges') result = [];
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'person.archive') archiveCalls += 1;
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });
  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(page.getByText(reason)).not.toBeVisible();
  const archive = page.getByRole('button', { name: 'Archive person' });
  await expect(archive).toHaveText('Archive');
  await archive.click();
  const dialog = page.getByRole('dialog', { name: 'Cannot archive person' });
  await expect(dialog.getByText(reason)).toBeVisible();
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(dialog).not.toBeVisible();
  expect(archiveCalls).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

for (const scope of ['catalogue_demo', 'full'] as const) {
  test(`People ${scope} member has no empty More actions modal`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route('**/api/me', route => route.fulfill({ json: {
      authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
      organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'member' }], crmScope: scope, crmPeopleEnabled: true, agencyExperience: true,
    } }));
    await page.route('**/api/crm/operations/*', route => {
      const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
      const result = operation === 'party.detail.get' ? {
        record: { id: 'person-1', kind: 'person', revision: 1, name: 'Adam Casey (Synthetic)', data: editablePersonData('Adam Casey (Synthetic)') },
        linkedParties: [], archiveBlockedReason: null,
      } : operation === 'role.badges' ? ['renter'] : operation === 'party.activity.list' ? { activities: [] } : { records: [], nextCursor: null };
      return route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
    });
    await page.goto('/account-proof#people/proof-org/person-1');
    await expect(page.getByRole('heading', { name: 'Adam Casey (Synthetic)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'More actions' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Merge a duplicate person' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Privacy and personal data' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit person' })).toBeVisible();
    const back = page.getByRole('button', { name: 'All people' });
    await expect(back).toBeVisible();
    await expect(back).toHaveAttribute('data-icon', 'left');
    if (scope === 'catalogue_demo') await page.screenshot({ path: '/tmp/people-back-catalogue-mobile.png', fullPage: true });
    await back.click();
    await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  });
}
