import { test as base, type Frame, type Page } from '@playwright/test';

const frameSelector = '#office-panel-proof';

async function officeFrame(page: Page): Promise<Frame> {
  const element = await page.waitForSelector(frameSelector);
  const frame = await element.contentFrame();
  if (!frame) throw new Error('The embedded office panel did not create a browser frame.');
  return frame;
}

async function openOfficePanel(page: Page, destination: string): Promise<void> {
  const url = new URL(destination, 'http://office.test');
  if (url.pathname !== '/account-proof' && url.pathname !== '/office-panel') {
    throw new Error(`Embedded office tests can only open account destinations, received ${url.pathname}.`);
  }
  const hash = url.hash || '#today';
  await page.goto('/');
  await page.evaluate(({ frameSelector, hash }) => {
    const frame = document.createElement('iframe');
    frame.id = frameSelector.slice(1);
    frame.title = 'DSH Office';
    frame.addEventListener('load', () => { frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin); });
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === 'dsh-office:panel-ready' || message?.type === 'dsh-office:signout-ready')
        frame.contentWindow?.postMessage({ type: 'dsh-office:panel-activity', active: true }, location.origin);
    });
    frame.src = `/office-panel?workspace=0123456789abcdef0123456789abcdef&organisation=proof-org${hash}`;
    frame.style.width = '100vw';
    frame.style.height = '100vh';
    frame.style.border = '0';
    document.documentElement.style.margin = '0';
    document.body.style.margin = '0';
    document.body.replaceChildren(frame);
    addEventListener('message', event => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const message = event.data as { type?: unknown; value?: unknown; destination?: unknown } | null;
      if ((message?.type === 'dsh-office:section' || message?.type === 'dsh-office:destination')
        && typeof message.destination === 'string' && message.destination.startsWith('#')) {
        const child = frame.contentWindow;
        if (child) child.location.hash = message.destination;
      }
      if (message?.type === 'dsh-office:signed-out' && typeof message.value === 'string') {
        frame.contentWindow?.postMessage({ type: 'dsh-office:signed-out-ack', value: message.value }, location.origin);
      }
    });
  }, { frameSelector, hash });
  await officeFrame(page);
}

/**
 * A Page-compatible fixture whose document operations address the authorised
 * account iframe. Network interception, viewport control, keyboard input and
 * screenshots continue to use the real outer workspace page.
 */
export const test = base.extend<{ page: Page }>({
  page: async ({ page }, use) => {
    const embedded = new Proxy(page, {
      get(target, property, receiver) {
        if (property === 'goto') {
          return async (destination: string) => {
            await openOfficePanel(target, destination);
            return null;
          };
        }
        if (property === 'reload') {
          return async () => {
            const frame = await officeFrame(target);
            await frame.evaluate(() => location.reload());
            await frame.waitForLoadState('domcontentloaded');
            return null;
          };
        }
        if (property === 'evaluate') {
          return async (...args: Parameters<Frame['evaluate']>) => (await officeFrame(target)).evaluate(...args);
        }
        if (property === 'locator' || property === 'getByAltText' || property === 'getByLabel'
          || property === 'getByRole' || property === 'getByText') {
          const locator = target.frameLocator(frameSelector) as unknown as Record<PropertyKey, unknown>;
          const method = locator[property];
          if (typeof method !== 'function') throw new Error(`The office frame does not support ${String(property)}.`);
          return method.bind(locator);
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Page;
    await use(embedded);
  },
});
