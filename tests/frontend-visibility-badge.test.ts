import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VisibilityBadge } from '../apps/frontend/src/shared/VisibilityBadge.js';

describe('visibility badges', () => {
  it.each([
    ['shared', 'Shared with agency'],
    ['private', 'Private to you'],
  ] as const)('labels %s material without relying on colour', (visibility, label) => {
    const markup = renderToStaticMarkup(createElement(VisibilityBadge, { visibility }));
    expect(markup).toContain(label);
    expect(markup).toContain(`visibility-badge--${visibility}`);
  });
});
