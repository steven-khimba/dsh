import { expect, test } from '@playwright/test';

test('mobile account Back follows the active marked page and rejects inactive requests', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/me', route => route.fulfill({ json: {
    authenticated: true, user: { id: 'proof-user', email: 'proof@example.test' }, organisationId: 'proof-org',
    organisations: [{ id: 'proof-org', name: 'Agency', role: 'owner' }], crmScope: 'full', crmPeopleEnabled: true, agencyExperience: true,
  } }));
  await page.route('**/api/crm/operations/*', route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    const person = { id: 'person-1', kind: 'person', revision: 1, name: 'Ada', data: {
      displayName: 'Ada', givenName: null, familyName: null, assignedStaffId: null, preferredChannel: null,
      emails: [], telephones: [], addresses: [], source: null, aliases: [], externalSourceIds: {}, objections: [], processingPurposes: [], consentEvidenceDocumentIds: [],
    } };
    const result = operation === 'party.detail.get' ? { record: person, linkedParties: [], archiveBlockedReason: null }
      : operation === 'role.badges' ? [] : operation === 'party.activity.list' ? { activities: [] } : { records: [], nextCursor: null };
    return route.fulfill({ headers: { 'x-office-organisation': 'proof-org' }, json: { result } });
  });
  await page.goto('/');
  await page.evaluate(() => {
    const state = { available: false };
    Object.assign(window, { backProof: state });
    const frame = document.createElement('iframe');
    frame.id = 'account'; frame.style.width = '100vw'; frame.style.height = '100vh';
    frame.src = '/office-panel?workspace=0123456789abcdef0123456789abcdef&organisation=proof-org#people/proof-org/person-1';
    window.addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      if (event.data?.type === 'dsh-office:panel-ready') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:back-support' }, location.origin);
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
      } else if (event.data?.type === 'dsh-office:back-state') state.available = event.data.available === true;
    });
    document.body.replaceChildren(frame);
  });
  const frame = page.frameLocator('#account');
  await expect(frame.getByRole('heading', { name: 'Ada' })).toBeVisible();
  const back = frame.getByRole('button', { name: 'All people' });
  await expect(back).toBeVisible();
  await expect(back).toHaveAttribute('data-icon', 'left');
  await expect.poll(() => page.evaluate(() => (window as unknown as { backProof: { available: boolean } }).backProof.available)).toBe(false);
  const bounds = await back.boundingBox();
  const heading = await frame.getByRole('heading', { name: 'Ada', exact: true }).boundingBox();
  expect(bounds).not.toBeNull();
  expect(heading).not.toBeNull();
  expect(bounds!.width).toBeGreaterThanOrEqual(44);
  expect(bounds!.height).toBeGreaterThanOrEqual(44);
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(heading!.x);
  await page.setViewportSize({ width: 1024, height: 844 });
  await expect(back).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(back).toBeVisible();
  const send = async (data: object) => page.locator('#account').evaluate((element, message) => {
    (element as HTMLIFrameElement).contentWindow?.postMessage(message, location.origin);
  }, data);
  await send({ type: 'dsh-office:panel-activity', active: false });
  await expect.poll(() => page.evaluate(() => (window as unknown as { backProof: { available: boolean } }).backProof.available)).toBe(false);
  await send({ type: 'dsh-office:back' });
  await expect(frame.getByRole('heading', { name: 'Ada' })).toBeVisible();
  await send({ type: 'dsh-office:panel-activity', active: true });
  await frame.getByRole('button', { name: 'Edit person' }).click();
  await expect(frame.getByRole('heading', { name: 'Edit Ada' })).toBeVisible();
  const cancel = frame.getByRole('button', { name: 'Cancel', exact: true });
  await expect(cancel).toBeVisible();
  await frame.locator('body').evaluate(() => {
    const proof = { received: false };
    Object.assign(window, { mobileBackRequestProof: proof });
    window.addEventListener('message', event => {
      if (event.source === window.parent && event.origin === location.origin
        && typeof event.data === 'object' && event.data !== null
        && (event.data as { type?: unknown }).type === 'dsh-office:back') proof.received = true;
    });
  });
  await cancel.evaluate(element => { (element as HTMLButtonElement).disabled = true; });
  await expect.poll(() => page.evaluate(() => (window as unknown as { backProof: { available: boolean } }).backProof.available)).toBe(false);
  await send({ type: 'dsh-office:back' });
  await expect.poll(() => frame.locator('body').evaluate(() => (window as unknown as { mobileBackRequestProof: { received: boolean } }).mobileBackRequestProof.received)).toBe(true);
  await expect(frame.getByRole('heading', { name: 'Edit Ada' })).toBeVisible();
  await cancel.evaluate(element => { (element as HTMLButtonElement).disabled = false; });
  await expect.poll(() => page.evaluate(() => (window as unknown as { backProof: { available: boolean } }).backProof.available)).toBe(true);
  await send({ type: 'dsh-office:back' });
  await expect(frame.getByRole('heading', { name: 'Ada', exact: true })).toBeVisible();
  await expect(back).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { backProof: { available: boolean } }).backProof.available)).toBe(false);
  await back.click();
  await expect(frame.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { backProof: { available: boolean } }).backProof.available)).toBe(false);
});
