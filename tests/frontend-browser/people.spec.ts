import { expect } from '@playwright/test';
import { test } from './embedded-office.js';

const personRecord = (displayName = 'Ada Lovelace', id = 'person-1', revision = 4) => ({
  id, kind: 'person', revision, name: displayName, data: {
    displayName, givenName: null, familyName: null, assignedStaffId: null, preferredChannel: null,
    emails: [], telephones: [], addresses: [], source: null, aliases: [], externalSourceIds: {}, objections: [],
    processingPurposes: [], consentEvidenceDocumentIds: [],
  },
});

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
        record: personRecord('Ada Lovelace', 'person-1', 1),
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
        record: personRecord('Ada Lovelace', 'person-1', 1),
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

test('a saved People edit remains visible when its follow-up detail refresh fails', async ({ page }) => {
  let saved = false;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/staff', route => route.fulfill({
    headers: { 'x-office-organisation': 'proof-org' }, json: { staff: [] },
  }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') {
      if (saved) {
        await route.fulfill({ status: 503, json: { error: 'CRM detail refresh unavailable' } }).catch(() => undefined);
        return;
      }
      result = { record: personRecord(), linkedParties: [], archiveBlockedReason: null };
    } else if (operation === 'person.update') {
      saved = true;
      result = personRecord('Ada Byron', 'person-1', 5);
    } else if (operation === 'person.consentEvidence.list') result = { documents: [] };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit person' }).click();
  await page.getByLabel('Display name').fill('Ada Byron');
  await page.getByRole('button', { name: 'Save changes' }).click();

  await expect(page.getByRole('heading', { name: 'Ada Byron' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('CRM detail refresh unavailable');
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('a People edit fails closed when access is lost during its follow-up read', async ({ page }) => {
  let saved = false;
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/staff', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { staff: [] } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') {
      if (saved) { await route.fulfill({ status: 403, json: { error: 'People access was removed' } }); return; }
      result = { record: personRecord(), linkedParties: [], archiveBlockedReason: null };
    } else if (operation === 'person.update') { saved = true; result = personRecord('Ada Byron', 'person-1', 5); }
    else if (operation === 'person.consentEvidence.list') result = { documents: [] };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit person' }).click();
  await page.getByLabel('Display name').fill('Ada Byron');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('alert')).toContainText('People access was removed');
  await expect(page.getByRole('heading', { name: 'Ada Byron' })).toHaveCount(0);
});

test('a completed People mutation cannot pull navigation back to its old record', async ({ page }) => {
  let releaseSave: (() => void) | undefined;
  const saveResponse = new Promise<void>(resolve => { releaseSave = resolve; });
  let markSaveStarted: (() => void) | undefined;
  const saveStarted = new Promise<void>(resolve => { markSaveStarted = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/staff', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { staff: [] } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: personRecord(), linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'person.update') { markSaveStarted?.(); await saveResponse; result = personRecord('Ada Byron', 'person-1', 5); }
    else if (operation === 'person.directory.list') result = { records: [personRecord()], nextCursor: null };
    else if (operation === 'person.consentEvidence.list') result = { documents: [] };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit person' }).click();
  await page.getByLabel('Display name').fill('Ada Byron');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await saveStarted;
  await page.evaluate(() => { location.hash = '#people'; });
  await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  releaseSave?.();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#people');
  await expect(page.getByRole('heading', { name: 'Ada Byron' })).toHaveCount(0);
});

test('an older same-record detail response cannot replace a newer route read', async ({ page }) => {
  let saved = false, postSaveReads = 0;
  let releaseOld: (() => void) | undefined;
  const oldResponse = new Promise<void>(resolve => { releaseOld = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/staff', route => route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { staff: [] } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    let result: unknown;
    if (operation === 'party.detail.get') {
      if (saved) {
        postSaveReads += 1;
        if (postSaveReads === 1) await oldResponse;
        result = personRecord(postSaveReads === 1 ? 'Ada Byron' : 'Ada King', 'person-1', postSaveReads === 1 ? 5 : 6);
      } else result = { record: personRecord(), linkedParties: [], archiveBlockedReason: null };
      if (saved) result = { record: result, linkedParties: [], archiveBlockedReason: null };
    } else if (operation === 'person.update') { saved = true; result = personRecord('Ada Byron', 'person-1', 5); }
    else if (operation === 'person.directory.list') result = { records: [personRecord()], nextCursor: null };
    else if (operation === 'person.consentEvidence.list') result = { documents: [] };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit person' }).click();
  await page.getByLabel('Display name').fill('Ada Byron');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('heading', { name: 'Ada Byron' })).toBeVisible();
  await page.evaluate(() => { location.hash = '#people'; });
  await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await page.evaluate(() => { location.hash = '#people/proof-org/person-1'; });
  await expect(page.getByRole('heading', { name: 'Ada King' })).toBeVisible();
  releaseOld?.();
  await expect(page.getByRole('heading', { name: 'Ada King' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ada Byron' })).toHaveCount(0);
});

test('a People editor discards search results after the query changes', async ({ page }) => {
  let releaseFirst: (() => void) | undefined;
  const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
  let markFirstStarted: (() => void) | undefined;
  const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const body = route.request().postDataJSON() as { input: { query?: string } };
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: {
      id: 'organisation-1', kind: 'organisation', revision: 2, name: 'Proof Estates', data: {
        legalName: 'Proof Estates Limited', tradingName: 'Proof Estates', entityType: 'company',
        registrationJurisdiction: null, registrationNumber: null, emails: [], telephones: [], addresses: [], associatedPersonIds: [],
      },
    }, linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'person.search') {
      if (body.input.query === 'Ada') { markFirstStarted?.(); await firstResponse; }
      result = [personRecord(body.input.query === 'Ada' ? 'Ada Lovelace' : 'Grace Hopper', body.input.query === 'Ada' ? 'person-1' : 'person-2', 1)];
    } else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/organisation-1');
  await expect(page.getByRole('heading', { name: 'Proof Estates' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit organisation' }).click();
  const search = page.getByLabel('Find a person');
  await search.fill('Ada');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await firstStarted;
  await search.fill('Grace');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('button', { name: /Grace Hopper/u })).toBeVisible();
  releaseFirst?.();
  await expect(page.getByRole('button', { name: /Ada Lovelace/u })).toHaveCount(0);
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
    if (operation === 'party.detail.get') result = { record: personRecord(), linkedParties: [], archiveBlockedReason: null };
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
    if (operation === 'party.detail.get') result = { record: personRecord(), linkedParties: [], archiveBlockedReason: null };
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

test('relationship search cannot apply stale candidates from another target kind', async ({ page }) => {
  let releaseParty: (() => void) | undefined;
  const partyResponse = new Promise<void>(resolve => { releaseParty = resolve; });
  let partyStarted: (() => void) | undefined;
  const partyRequest = new Promise<void>(resolve => { partyStarted = resolve; });
  let created: Record<string, unknown> | undefined;

  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const body = route.request().postDataJSON() as { input: Record<string, unknown> };
    let result: unknown;
    if (operation === 'party.detail.get') result = { record: personRecord(), linkedParties: [], archiveBlockedReason: null };
    else if (operation === 'relationship.listFor') result = { records: [] };
    else if (operation === 'party.activity.list') result = { activities: [] };
    else if (operation === 'role.badges') result = [];
    else if (operation === 'party.search') {
      partyStarted?.(); await partyResponse;
      result = [{ id: 'person-2', kind: 'person', revision: 1, data: { displayName: 'Grace Hopper' } }];
    } else if (operation === 'property.catalogue.list') {
      result = { properties: [{ id: 'property-1', title: '1 Main Street' }] };
    } else if (operation === 'relationship.people.create') {
      created = body.input; result = { id: 'relationship-1' };
    } else throw new Error(`Unexpected CRM operation ${operation}`);
    await route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } }).catch(() => undefined);
  });

  await page.goto('/account-proof#people/proof-org/person-1');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.getByRole('button', { name: 'Add relationship', exact: true }).click();
  await page.getByLabel('Link to').selectOption('party');
  await page.getByLabel('Search', { exact: true }).fill('Grace');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await partyRequest;

  await page.getByLabel('Link to').selectOption('property');
  await page.getByLabel('Search', { exact: true }).fill('Main');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('button', { name: '1 Main Street' })).toBeVisible();
  releaseParty?.();
  await expect(page.getByRole('button', { name: 'Grace Hopper' })).toHaveCount(0);
  await page.getByRole('button', { name: '1 Main Street' }).click();
  const form = page.locator('form.people-relationship-form');
  await form.getByLabel('Role').selectOption('owner');
  await form.getByRole('button', { name: 'Add relationship' }).click();
  await expect.poll(() => created).toMatchObject({ data: expect.objectContaining({ targetKind: 'property', targetId: 'property-1' }) });
});

test('a successful merge leaves the survivor ready for another search', async ({ page }) => {
  const survivor = personRecord();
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
