/**
 * Keep a direct account link when scripting is disabled. The interactive
 * footer belongs to the sidebar, outside the workspace panel's layout.
 */
export function renderAccountFooter(html: string, href: string): string {
  if (html.includes('id="dsh-office-footer"')) return html;

  // A bare account URL now opens the workspace; keep this explicit escape route.
  const accountHref = href.includes('#') ? href : `${href}#work`;
  const footer = `<noscript><footer id="dsh-office-footer"><a href="${accountHref}">Account</a></footer></noscript>`;

  return html.replace(/<body\b[^>]*>/i, openingTag => openingTag + footer);
}
