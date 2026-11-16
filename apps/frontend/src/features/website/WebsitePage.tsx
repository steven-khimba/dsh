import { useEffect, useState } from 'react';
import { loadWebsiteConfiguration } from '../../adapters/website-configuration-client.js';
import type { FeatureProps } from '../../contracts/application.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { WebsitePagesPanel } from './WebsitePagesPanel.js';
import { WebsiteNewsPanel } from './WebsiteNewsPanel.js';
import { WebsiteConfigurationPanel } from './WebsiteConfigurationPanel.js';
import { WebsiteRoutingPanel } from './WebsiteRoutingPanel.js';
import './website.css';

const pages = [{ id: 'pages', label: 'Pages' }, { id: 'news', label: 'News' }, { id: 'settings', label: 'Settings' }] as const;

export function WebsitePage({ client, profile, hash, onNavigate }: FeatureProps) {
  const section = hash === '#website/news' ? 'news' : hash === '#website/settings' ? 'settings' : 'pages';
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set([section]));
  if (!visited.has(section)) setVisited(new Set([...visited, section]));
  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    loadWebsiteConfiguration(client).then(value => { if (active) setOrigin(value.publicOrigin); }).catch(() => { if (active) setOrigin(null); });
    return () => { active = false; };
  }, [client]);
  if (!profile.organisationId) return <><PageHeader title="Website" /><p>Choose an organisation to manage its website.</p></>;
  return <div className="website-page"><PageHeader title="Website" description="Manage the information published on your website." />
    <nav className="website-nav" aria-label="Website administration">{pages.map(page => <a key={page.id} href={`#website/${page.id}`}
      aria-current={section === page.id ? 'page' : undefined} onClick={event => { event.preventDefault(); onNavigate(`#website/${page.id}`); }}>{page.label}</a>)}</nav>
    {visited.has('pages') ? <div hidden={section !== 'pages'}><h2>Pages</h2><WebsitePagesPanel client={client} publicOrigin={origin} /></div> : null}
    {visited.has('news') ? <div hidden={section !== 'news'}><h2>News</h2><WebsiteNewsPanel client={client} publicOrigin={origin} /></div> : null}
    {visited.has('settings') ? <div hidden={section !== 'settings'}><h2>Website settings</h2><WebsiteConfigurationPanel client={client} />
      <WebsiteRoutingPanel client={client} organisationId={profile.organisationId} />
      <p>Manage property status, website publication and submissions in <a href="#properties" onClick={event => { event.preventDefault(); onNavigate('#properties'); }}>Properties</a>.</p>
    </div> : null}
  </div>;
}
