import { describe, expect, it } from 'vitest';
import { renderAccountFooter } from '../packages/hosted-office/src/account-footer.js';

const INDEX = '<!doctype html><html><head></head><body><div id="root"></div></body></html>';

describe('hosted account footer', () => {
  it('offers a direct fallback without reserving workspace space', () => {
    const rendered = renderAccountFooter(INDEX, 'https://dsh.khimba.ai/account');

    expect(rendered).toContain('<noscript><footer id="dsh-office-footer">');
    expect(rendered).toContain('href="https://dsh.khimba.ai/account#files"');
    expect(rendered).not.toContain('<style');
  });

  it('preserves an explicit account destination', () => {
    expect(renderAccountFooter(INDEX, 'https://dsh.khimba.ai/account#settings'))
      .toContain('href="https://dsh.khimba.ai/account#settings"');
  });

  it('does not inject a second footer when an index is rendered twice', () => {
    const rendered = renderAccountFooter(INDEX, 'https://dsh.khimba.ai/account');
    const renderedAgain = renderAccountFooter(rendered, 'https://dsh.khimba.ai/account');

    expect(renderedAgain).toBe(rendered);
  });
});
