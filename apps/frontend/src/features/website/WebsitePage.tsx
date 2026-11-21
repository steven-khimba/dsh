import { useEffect, useState } from 'react';
import { loadWebsiteEditorAccess, type WebsiteEditorAccess } from '../../adapters/website-editor-client.js';
import type { FeatureProps } from '../../contracts/application.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { WebsiteRoutingPanel } from './WebsiteRoutingPanel.js';
import { WebsiteIntakeCapabilityPanel, WebsiteSubmissionsPanel } from './WebsiteSubmissionsPanel.js';
import './website.css';

const pages = [{ id: 'pages', label: 'Pages' }, { id: 'news', label: 'News' }, { id: 'submissions', label: 'Submissions' }, { id: 'settings', label: 'Settings' }] as const;

function editorUrl(state: WebsiteEditorAccess | null, section: 'pages' | 'news' | 'settings'): string | null {
  if (state?.publicOrigin && state.editorAreas?.[section]) {
    return new URL(`/staff/editor/${section}`, state.publicOrigin).href;
  }
  return null;
}

export function WebsitePage({ client, profile, hash, onNavigate }: FeatureProps) {
  const role = profile.organisations.find(item => item.id === profile.organisationId)?.role;
  const elevated = role === 'owner' || role === 'admin';
  const section = hash === '#website/submissions' || !elevated ? 'submissions' : hash === '#website/news' ? 'news' : hash === '#website/settings' ? 'settings' : 'pages';
  const [intakeRevision, setIntakeRevision] = useState(0);
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set([section]));
  if (!visited.has(section)) setVisited(new Set([...visited, section]));
  const [website, setWebsite] = useState<{ organisationId: string; value: WebsiteEditorAccess | null }>();
  const organisationId = profile.organisationId;
  useEffect(() => {
    if (!elevated || !organisationId) return;
    let active = true;
    const apply = (value: WebsiteEditorAccess | null) => {
      if (active) setWebsite({ organisationId, value });
    };
    loadWebsiteEditorAccess(client).then(apply).catch(() => { apply(null); });
    return () => { active = false; };
  }, [client, elevated, organisationId]);
  if (!organisationId) return <><PageHeader title="Website" /><p>Choose an organisation to manage its website.</p></>;
  const currentWebsite = website?.organisationId === organisationId ? website : undefined;
  const editingLink = section === 'pages' || section === 'news'
    ? editorUrl(currentWebsite?.value ?? null, section) : null;
  const settingsLink = editorUrl(currentWebsite?.value ?? null, 'settings');
  return <div className="website-page"><PageHeader title="Website" description="Manage the information published on your website." />
    <nav className="website-nav" aria-label="Website administration">{pages.filter(page => elevated || page.id === 'submissions').map(page => {
      const external = page.id === 'pages' || page.id === 'news'
        ? editorUrl(currentWebsite?.value ?? null, page.id) : null;
      const local = `#website/${page.id}`;
      return <a key={page.id} href={external ?? local} aria-current={section === page.id ? 'page' : undefined}
        target={external ? '_blank' : undefined} rel={external ? 'noreferrer' : undefined}
        onClick={external ? undefined : event => { event.preventDefault(); onNavigate(local); }}>{page.label}</a>;
    })}</nav>
    {section === 'pages' || section === 'news' ? <section>
      <h2>{section === 'pages' ? 'Pages' : 'News'}</h2>
      {!currentWebsite ? <p role="status">Checking website access…</p>
        : !currentWebsite.value ? <p role="status">Website editing is temporarily unavailable.</p>
          : editingLink ? <p><a href={editingLink} target="_blank" rel="noreferrer">Open website editor</a></p>
            : <p>Website editing is not enabled for this site.</p>}
    </section> : null}
    {visited.has('submissions') ? <div hidden={section !== 'submissions'}>
      <WebsiteSubmissionsPanel client={client} organisationId={profile.organisationId} onNavigate={onNavigate}
        refreshToken={intakeRevision} canManagePrivacy={elevated} canOpenProspects={profile.crmScope === 'full'} />
      {elevated ? <WebsiteIntakeCapabilityPanel client={client} peopleEnabled={profile.crmScope === 'full' || profile.crmPeopleEnabled === true}
        onChanged={() => { setIntakeRevision(value => value + 1); }} /> : null}
    </div> : null}
    {elevated && visited.has('settings') ? <div hidden={section !== 'settings'}><h2>Website settings</h2>
      <section className="website-settings-handoff"><h3>Public website details</h3>
        <p>Edit the business name and description, social links, offices and opening hours, and public team on the website.</p>
        {!currentWebsite ? <p role="status">Checking website access…</p>
          : !currentWebsite.value ? <p role="status">Website settings are temporarily unavailable.</p>
            : settingsLink ? <p><a href={settingsLink}
              target="_blank" rel="noreferrer">Open website settings</a></p>
              : <p>Website settings are not enabled for this site.</p>}
      </section>
      <WebsiteRoutingPanel client={client} organisationId={profile.organisationId} />
      <p>Manage property status and website publication in <a href="#properties" onClick={event => { event.preventDefault(); onNavigate('#properties'); }}>Properties</a>.</p>
    </div> : null}
  </div>;
}
