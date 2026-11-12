import { expect, test, type Page } from '@playwright/test';

const trustedOrigin = 'http://localhost:4387';
const hostileOrigin = 'http://127.0.0.1:4387';

async function addFrame(page: Page, id: string, url = `${trustedOrigin}/peer`): Promise<void> {
  await page.evaluate(async ({ frameId, frameUrl }) => window.bridgeProof.addFrame(frameId, frameUrl), {
    frameId: id,
    frameUrl: url,
  });
}

async function beginWait(page: Page, frameId: string, nonce: string, timeoutMs = 400): Promise<string> {
  return page.evaluate(({ id, value, origin, timeout }) => window.bridgeProof.startWait(id, value, origin, timeout), {
    id: frameId,
    value: nonce,
    origin: trustedOrigin,
    timeout: timeoutMs,
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Frame bridge proof' })).toBeVisible();
});

test('accepts an acknowledgement only from the expected iframe and origin', async ({ page }) => {
  await addFrame(page, 'account');
  const key = await beginWait(page, 'account', 'trusted-nonce');
  await page.evaluate(() => window.bridgeProof.sendAck('account', 'trusted-nonce'));
  await expect(page.evaluate(waitKey => window.bridgeProof.waitResult(waitKey), key)).resolves.toBe(true);
});

test('rejects the expected window after it navigates to a wrong origin', async ({ page }) => {
  await addFrame(page, 'account');
  const key = await beginWait(page, 'account', 'wrong-origin', 300);
  await page.evaluate(url => window.bridgeProof.navigateFrame('account', url), `${hostileOrigin}/peer`);
  await page.evaluate(() => window.bridgeProof.sendAck('account', 'wrong-origin'));
  await expect(page.evaluate(waitKey => window.bridgeProof.waitResult(waitKey), key)).resolves.toBe(false);
});

test('rejects an acknowledgement from a same-origin sibling frame', async ({ page }) => {
  await addFrame(page, 'account');
  await addFrame(page, 'sibling');
  const key = await beginWait(page, 'account', 'sibling-nonce', 300);
  await page.evaluate(() => window.bridgeProof.sendAck('sibling', 'sibling-nonce'));
  await expect(page.evaluate(waitKey => window.bridgeProof.waitResult(waitKey), key)).resolves.toBe(false);
});

test('rejects a replacement iframe but accepts it through a newly bound bridge', async ({ page }) => {
  await addFrame(page, 'account');
  const staleKey = await beginWait(page, 'account', 'replacement-nonce', 300);
  await page.evaluate(url => window.bridgeProof.replaceFrame('account', url), `${trustedOrigin}/peer`);
  await page.evaluate(() => window.bridgeProof.sendAck('account', 'replacement-nonce'));
  await expect(page.evaluate(waitKey => window.bridgeProof.waitResult(waitKey), staleKey)).resolves.toBe(false);

  const currentKey = await beginWait(page, 'account', 'current-nonce');
  await page.evaluate(() => window.bridgeProof.sendAck('account', 'current-nonce'));
  await expect(page.evaluate(waitKey => window.bridgeProof.waitResult(waitKey), currentKey)).resolves.toBe(true);
});

test('aborts an old identity wait and ignores its delayed acknowledgement', async ({ page }) => {
  await addFrame(page, 'account');
  const oldKey = await beginWait(page, 'account', 'old-identity', 800);
  await page.evaluate(() => {
    window.bridgeProof.sendAck('account', 'old-identity', 120);
  });
  await page.evaluate(waitKey => window.bridgeProof.abortWait(waitKey), oldKey);

  const currentKey = await beginWait(page, 'account', 'current-identity', 800);
  await page.evaluate(() => window.bridgeProof.sendAck('account', 'current-identity', 240));

  await expect(page.evaluate(waitKey => window.bridgeProof.waitResult(waitKey), oldKey)).resolves.toBe(false);
  await expect(page.evaluate(waitKey => window.bridgeProof.waitResult(waitKey), currentKey)).resolves.toBe(true);
});
