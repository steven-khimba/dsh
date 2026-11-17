import { expect, type Page, type Route } from '@playwright/test';
import { test } from './embedded-office.js';

const profile = {
  authenticated: true,
  user: { id: 'proof-user', email: 'proof@example.test' },
  organisationId: 'proof-org',
  organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
  agencyExperience: true,
  crmScope: 'full',
  crmPeopleEnabled: true,
  providers: { google: true, microsoft: false },
  estateAgents: { enabled: true, voiceEnabled: false },
  theme: { appearance: 'light' },
};

async function fulfilScoped(route: Route, json: unknown): Promise<void> {
  await route.fulfill({
    headers: { 'x-office-organisation': 'proof-org' },
    json,
  });
}

async function installPageFixtures(page: Page): Promise<void> {
  await page.route('**/api/me', route => route.fulfill({ json: profile }));
  await page.route('**/api/today?*', route => {
    const section = new URL(route.request().url()).searchParams.get('section');
    return fulfilScoped(route, { section, updatedAt: '2026-11-14T09:00:00.000Z', items: [] });
  });
  await page.route('**/api/crm/operations/*', route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '');
    if (operation === 'property.catalogue.list') {
      return fulfilScoped(route, { result: { properties: [{
        id: 'property-1', revision: 1, title: 'Coach House Yard', address: 'Johnstown, Co. Kildare',
        category: 'residential', subtype: 'house', bedrooms: 3, bathrooms: 2,
        priceDisplay: '€580,000', marketingType: 'sale', status: 'for_sale', primaryImageUrl: null,
        archivedAt: null,
      }], next: null } });
    }
    if (operation === 'person.directory.list') {
      return fulfilScoped(route, { result: { records: [], nextCursor: null } });
    }
    throw new Error(`Unexpected CRM operation in page-header proof: ${operation}`);
  });
  await page.route('**/connections', route => fulfilScoped(route, { connections: [] }));
  await page.route('**/api/workspace', route => fulfilScoped(route, { conversations: [] }));
  await page.route('**/api/members', route => fulfilScoped(route, { organisationId: 'proof-org', members: [] }));
}

async function expectCompactHeader(page: Page, title: string, width: number): Promise<void> {
  const heading = page.getByRole('heading', { name: title, exact: true, level: 1 });
  await expect(heading).toBeVisible();
  const geometry = await heading.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      x: rect.x,
      y: rect.y,
      right: rect.right,
      fontSize: style.fontSize,
      lineHeight: style.lineHeight,
      viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect.soft(geometry.y, `${title} top edge`).toBeCloseTo(10, 0);
  expect.soft(geometry.x, `${title} leading edge`).toBeCloseTo(20, 0);
  expect.soft(geometry.fontSize, `${title} font size`).toBe('22px');
  expect.soft(geometry.lineHeight, `${title} line height`).toBe('28px');
  expect.soft(geometry.right, `${title} right edge`).toBeLessThanOrEqual(width);
  expect.soft(geometry.scrollWidth, `${title} document width`).toBeLessThanOrEqual(width);
}

test('mobile directories avoid repeating the persistent shell title', async ({ page }, testInfo) => {
  await installPageFixtures(page);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const destination of [
      { hash: 'today', title: 'Today', settled: 'You’re all caught up.' },
      { hash: 'properties', title: 'Properties', settled: 'Coach House Yard' },
      { hash: 'people', title: 'People', settled: 'There are no people in this agency yet.' },
      { hash: 'settings', title: 'Settings', settled: 'Appearance' },
    ]) {
      await page.goto(`/account-proof#/${destination.hash}`);
      await expect(page.getByText(destination.settled, { exact: true }).first()).toBeVisible();
      if (destination.hash === 'today') {
        await expect(page.getByRole('heading', { name: 'Today', exact: true, level: 1 })).toHaveCount(1);
        await expect(page.locator('.today-welcome')).toBeVisible();
        expect(await page.locator('html').evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(width);
      } else if (destination.hash === 'people' || destination.hash === 'properties') {
        const header = page.locator('.office-page-header--mobile-shell-title');
        await expect(header).toHaveCSS('position', 'absolute');
        await expect(header).toHaveCSS('clip-path', 'inset(50%)');
        expect(await header.evaluate(element => element.getBoundingClientRect().height)).toBe(1);
        await expect(page.getByRole('heading', { name: destination.title, exact: true, level: 1 })).toHaveCount(1);
        expect(await page.locator('html').evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(width);
      } else await expectCompactHeader(page, destination.title, width);
      if (width === 390 && destination.hash === 'properties') {
        await page.screenshot({ path: testInfo.outputPath('properties-header-390.png'), fullPage: true });
      }
    }
  }
});

test('account page headings use the shared desktop scale and top edge', async ({ page }) => {
  await installPageFixtures(page);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/account-proof#/properties');
  await expect(page.getByText('Coach House Yard', { exact: true })).toBeVisible();
  const heading = page.getByRole('heading', { name: 'Properties', exact: true, level: 1 });
  const style = await heading.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    return { y: rect.y, fontSize: computed.fontSize, lineHeight: computed.lineHeight };
  });
  expect(style).toEqual({ y: 28, fontSize: '28px', lineHeight: '34px' });
});
