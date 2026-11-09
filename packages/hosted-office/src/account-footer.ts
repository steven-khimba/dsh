const FOOTER_HEIGHT = '36px';

/**
 * Reserve a footer below the DSH application for the hosted account link.
 *
 * Keeping the link in normal document flow is important: a fixed link can sit
 * above native controls (notably the scheduling editor's bottom-right Create
 * button) and receive their pointer events.
 */
export function renderAccountFooter(html: string, href: string): string {
  if (html.includes('id="dsh-office-footer"')) return html;

  const style = `<style id="dsh-office-footer-style">
body>#root{height:calc(100% - ${FOOTER_HEIGHT})}
#dsh-office-footer{box-sizing:border-box;height:${FOOTER_HEIGHT};display:flex;align-items:center;justify-content:flex-end;padding:0 18px;border-top:.5px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-alias-bg-base,#fff);font:12px system-ui}
#dsh-office-footer a{box-sizing:border-box;max-width:100%;overflow:hidden;color:var(--dsw-alias-label-secondary,#555);text-overflow:ellipsis;white-space:nowrap;text-decoration:none}
#dsh-office-footer a:hover{text-decoration:underline}
</style>`;
  // A bare account URL now opens the workspace; keep this explicit escape route.
  const accountHref = href.includes('#') ? href : `${href}#files`;
  const footer = `<footer id="dsh-office-footer"><a href="${accountHref}" aria-label="Return to DSH Office account and downloads">Account &amp; downloads ↗</a></footer>`;

  return html.replace('</head>', `${style}</head>`).replace('</body>', `${footer}</body>`);
}
