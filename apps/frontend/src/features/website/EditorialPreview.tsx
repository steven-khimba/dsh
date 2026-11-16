import type { WebsitePage } from '../../adapters/website-pages-client.js';
import type { WebsiteNewsArticle } from '../../adapters/website-news-client.js';

const legalLinks = {
  'dpc-raise-concern': { href: 'https://www.dataprotection.ie/en/individuals/exercising-your-rights/raising-concern-commission', label: 'Raise a concern with the Data Protection Commission' },
  'psra-register': { href: 'https://www.psr.ie/psra-registers/register-of-licensed-property-services-providers/', label: 'Search the PSRA register of licensed providers' },
  'psra-complaints': { href: 'https://www.psr.ie/consumers-information/investigation-of-complaints/', label: 'Read the PSRA complaints information' },
} as const;

export function WebsitePagePreview({ page }: { readonly page: WebsitePage }) {
  const content = page.latestVersion.content;
  const resources = content.legalResources;
  return <article className="website-preview" aria-label={`Preview of saved draft version ${String(page.latestVersion.version)}`}>
    <h1>{content.title}</h1>{content.description ? <p>{content.description}</p> : null}
    {content.sections.map(section => <section key={section.id}><h2>{section.heading}</h2>{section.body.map((paragraph, index) => <p key={String(index)}>{paragraph}</p>)}</section>)}
    {resources && (resources.contactEmail || (resources.officialLinks?.length ?? 0) > 0) ? <section><h2>Contact and official resources</h2>
      {resources.contactEmail ? <p>Questions about this page: <a href={`mailto:${resources.contactEmail}`}>{resources.contactEmail}</a></p> : null}
      {resources.officialLinks?.length ? <ul>{resources.officialLinks.map(id => <li key={id}><a href={legalLinks[id].href}>{legalLinks[id].label}</a></li>)}</ul> : null}
    </section> : null}
  </article>;
}

export function WebsiteNewsPreview({ article }: { readonly article: WebsiteNewsArticle }) {
  const content = article.latestVersion.content;
  const date = new Date(content.sourcePublishedAt * 1_000);
  return <article className="website-preview" aria-label={`Preview of saved draft version ${String(article.latestVersion.version)}`}>
    <h1>{content.title}</h1><p>{content.summary}</p><time dateTime={date.toISOString()}>{new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Dublin' }).format(date)}</time>
    {content.blocks.map((block, index) => block.type === 'paragraph'
      ? <p key={String(index)}>{block.text}</p> : block.level === 2 ? <h2 key={String(index)}>{block.text}</h2> : <h3 key={String(index)}>{block.text}</h3>)}
  </article>;
}
