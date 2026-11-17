import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  auditFrontendStylePolicy,
  readFrontendStyles,
  type FrontendStyleSource,
} from '../scripts/frontend-style-policy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let sources: FrontendStyleSource[];

function withFeatureCss(text: string): FrontendStyleSource[] {
  return [...sources, { source: 'apps/frontend/src/features/regression/regression.css', text }];
}

describe('frontend mobile style policy', () => {
  beforeAll(async () => { sources = await readFrontendStyles(root); });

  it('keeps repository styles within the shared mobile conventions', () => {
    expect(auditFrontendStylePolicy(sources)).toEqual([]);
  });

  it.each([
    'button { color:red }',
    'input[type="search"] { width:100% }',
    '.button.secondary { border:0 }',
    '.regression-sibling + button { opacity:.8 }',
    'button:not(.regression-exception) { opacity:.8 }',
    'button:has(.regression-child) { opacity:.8 }',
    ':is(.regression-page, button) { opacity:.8 }',
    '@media (max-width: 620px) { label, .text-button { display:grid } }',
  ])('rejects an unscoped feature control selector: %s', text => {
    expect(auditFrontendStylePolicy(withFeatureCss(text))).toContainEqual(
      expect.stringContaining('targets a shared control without a feature boundary'),
    );
  });

  it('accepts scoped selectors, including functional selector lists and data boundaries', () => {
    const errors = auditFrontendStylePolicy(withFeatureCss(`
      :where(.regression-page) button { min-height:var(--control-min-size) }
      .regression-page :is(input, select, textarea) { font:inherit }
      [data-regression-panel] > .secondary { border:0 }
    `));
    expect(errors).not.toContainEqual(expect.stringContaining('targets a shared control without a feature boundary'));
  });

  it('requires legacy vh sizing to have a later dvh fallback for the same property', () => {
    const missing = auditFrontendStylePolicy(withFeatureCss('.regression { max-height:calc(100vh - 20px) }'));
    expect(missing).toContainEqual(expect.stringContaining('max-height uses vh without a later max-height fallback using dvh'));

    const covered = auditFrontendStylePolicy(withFeatureCss(`
      .regression::before { content:"100vh is text" }
      .regression { max-height:calc(100vh - 20px); max-height:calc(100dvh - 20px) }
    `));
    expect(covered).not.toContainEqual(expect.stringContaining('uses vh without'));

    const wrongOrder = auditFrontendStylePolicy(withFeatureCss(`
      .regression { height:100dvh; height:100vh }
    `));
    expect(wrongOrder).toContainEqual(expect.stringContaining('height uses vh without a later height fallback using dvh'));
  });

  it('rejects explicit sub-44px button targets in phone media rules', () => {
    const errors = auditFrontendStylePolicy(withFeatureCss(`
      @media screen and (max-width: 767px) {
        .regression-page :is(button, .ghost-icon-button) { min-height:43px }
      }
    `));
    expect(errors).toContainEqual(expect.stringContaining('button-like controls inside max-width:767px must not declare min-height below 44px'));
  });

  it('does not confuse comments, strings, desktop rules or non-controls with mobile violations', () => {
    const errors = auditFrontendStylePolicy(withFeatureCss(`
      /* @media(max-width:320px){button{min-height:1px}} */
      .regression-page::after { content:"button { min-height: 1px }" }
      @media (max-width: 768px) { .regression-page button { min-height:32px } }
      @media (max-width: 390px) { .regression-badge { min-height:24px } }
    `));
    expect(errors).not.toContainEqual(expect.stringContaining('button-like controls'));
  });

  it('keeps the shared token values fixed', () => {
    const changed = sources.map(source => source.source === 'apps/frontend/src/styles.css'
      ? { ...source, text: source.text.replace('--control-min-size:44px', '--control-min-size:40px') }
      : source);
    expect(auditFrontendStylePolicy(changed)).toContain(
      'apps/frontend/src/styles.css: :root must define --control-min-size:44px; found 40px.',
    );
    expect(auditFrontendStylePolicy(withFeatureCss('.regression-page { --control-min-size:20px }'))).toContainEqual(
      expect.stringContaining('--control-min-size is owned by apps/frontend/src/styles.css :root and must not be redefined'),
    );
  });
});
