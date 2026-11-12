import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EmailPreviewBody, mailboxImagesToLoad } from '../apps/frontend/src/features/email/RichEmailBody.js';

describe('frontend email rich preview', () => {
  it('renders inert server-parsed HTML and the distinct plain-text alternative', () => {
    const markup = renderToStaticMarkup(createElement(EmailPreviewBody, { body: {
      text: 'Plain alternative only',
      html: '<p><strong>Formatted version only</strong></p>',
      rich: {
        nodes: [{ tag: 'p', children: [{ tag: 'strong', children: ['Formatted version only'] }] }, { tag: 'img', image: 0 }],
        images: [{ kind: 'remote', alt: 'Remote logo', source: 'https://tracking.example.test/logo.png' }],
        limited: false,
      },
    } }));

    expect(markup).toContain('<strong>Formatted version only</strong>');
    expect(markup).toContain('View plain-text alternative');
    expect(markup).toContain('Plain alternative only');
    expect(markup).toContain('[Remote logo]');
    expect(markup).not.toContain('tracking.example.test');
    expect(markup).not.toContain('<img');
  });

  it('escapes and labels HTML source when safe rich nodes are unavailable', () => {
    const markup = renderToStaticMarkup(createElement(EmailPreviewBody, { body: {
      text: 'Plain fallback', html: '<script>alert("never execute")</script>', rich: { nodes: [], images: [], limited: true },
    } }));
    expect(markup).toContain('Formatted HTML source (safe text display)');
    expect(markup).toContain('&lt;script&gt;alert(&quot;never execute&quot;)&lt;/script&gt;');
    expect(markup).toContain('Plain fallback');
    expect(markup).not.toContain('<script>');
  });
});

describe('frontend mailbox image consent', () => {
  const body = { nodes: [{ tag: 'img' as const, image: 0 }, { tag: 'img' as const, image: 1 }], images: [{ id: 'inline-ticket', kind: 'inline' as const, alt: 'Signature' }, { id: 'remote-ticket', kind: 'remote' as const, alt: 'Newsletter' }], limited: false };

  it('loads inline tickets but withholds remote tickets until explicit consent', () => {
    expect(mailboxImagesToLoad(body, false).map(image => image.id)).toEqual(['inline-ticket']);
    expect(mailboxImagesToLoad(body, true).map(image => image.id)).toEqual(['inline-ticket', 'remote-ticket']);
  });
});
