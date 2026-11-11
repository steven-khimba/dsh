/**
 * The only module allowed to assign innerHTML/outerHTML (enforced by the
 * no-restricted-syntax rules in eslint.config.mjs). setHtml/replaceHtml do
 * not sanitise: every interpolated value in markup passed here must already
 * be escaped with esc(), an allowlist helper (safeId/safePreviewUrl), or be
 * static/generated-safe content.
 */
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function setHtml(element, markup) { element.innerHTML = markup; }
export function replaceHtml(element, markup) { element.outerHTML = markup; }
