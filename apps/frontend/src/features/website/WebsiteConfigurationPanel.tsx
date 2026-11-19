import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import {
  loadWebsiteConfiguration,
  saveWebsiteConfiguration,
  type PublicWebsiteConfiguration,
  type PublicWebsiteOffice,
  type PublicWebsiteTeamMember,
  type WebsiteConfigurationState,
} from '../../adapters/website-configuration-client.js';
import { errorMessage } from '../../shared/Status.js';
import './website-configuration.css';

function blankOffice(offices: readonly PublicWebsiteOffice[]): PublicWebsiteOffice {
  const ids = new Set(offices.map(office => office.id));
  let suffix = 1;
  while (ids.has(`office-${String(suffix)}`)) suffix += 1;
  return { id: `office-${String(suffix)}`, name: '', address: '' };
}

function blankTeamMember(team: readonly PublicWebsiteTeamMember[]): PublicWebsiteTeamMember {
  const ids = new Set(team.map(member => member.id));
  let id = `public-team-${crypto.randomUUID()}`;
  while (ids.has(id)) id = `public-team-${crypto.randomUUID()}`;
  return { id, name: '' };
}

function editable(configuration: PublicWebsiteConfiguration | null): PublicWebsiteConfiguration {
  return configuration ?? { name: '', offices: [blankOffice([])] };
}

type ConfigurationSection = 'details' | 'social' | 'offices' | 'team';

const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

export function WebsiteConfigurationPanel({ client, onFocusChange }: { readonly client: OfficeClient; readonly onFocusChange?: (focused: boolean) => void }) {
  const nextOfficeKey = useRef(1);
  const handlingInvalid = useRef(false);
  const nextTeamKey = useRef(1);
  const [state, setState] = useState<WebsiteConfigurationState>();
  const [retry, setRetry] = useState(0);
  const [configuration, setConfiguration] = useState<PublicWebsiteConfiguration>(() => editable(null));
  const [officeKeys, setOfficeKeys] = useState<readonly string[]>(['public-office-row-0']);
  const [activeOfficeKey, setActiveOfficeKey] = useState<string | null>(null);
  const [activeSocialIndex, setActiveSocialIndex] = useState<number | null>(null);
  const [teamKeys, setTeamKeys] = useState<readonly string[]>([]);
  const [activeTeamKey, setActiveTeamKey] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [section, setSection] = useState<ConfigurationSection | null>(null);
  const dirty = state ? JSON.stringify(configuration) !== JSON.stringify(editable(state.configuration)) : false;
  const chooseSection = (value: ConfigurationSection | null) => { setSection(value); onFocusChange?.(value !== null); };
  useEffect(() => {
    const controller = new AbortController();
    loadWebsiteConfiguration(client)
      .then(value => { if (!controller.signal.aborted) {
        const next = editable(value.configuration);
        setState(value); setConfiguration(next);
        setOfficeKeys(next.offices.map(() => `public-office-row-${String(nextOfficeKey.current++)}`));
        setTeamKeys((next.team ?? []).map(() => `public-team-row-${String(nextTeamKey.current++)}`));
      } })
      .catch((error: unknown) => { if (!controller.signal.aborted) setFailure(errorMessage(error)); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => { controller.abort(); };
  }, [client, retry]);
  const patchOffice = (index: number, patch: Partial<PublicWebsiteOffice>) => {
    setConfiguration(current => ({ ...current,
      offices: current.offices.map((office, position) => position === index ? { ...office, ...patch } : office) }));
    setConfirmed(false); setSaved(false);
  };
  const patchTeamMember = (index: number, patch: Partial<PublicWebsiteTeamMember>) => {
    setConfiguration(current => ({ ...current,
      team: (current.team ?? []).map((member, position) => position === index ? { ...member, ...patch } : member) }));
    setConfirmed(false); setSaved(false);
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!state || !confirmed || busy) return;
    setBusy(true); setFailure(undefined); setSaved(false);
    saveWebsiteConfiguration(client, state, configuration)
      .then(value => { setState(value); setConfiguration(editable(value.configuration)); setConfirmed(false); setSaved(true); })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  return <section className="property-catalogue-admin property-website-configuration">
    {busy && !state ? <p role="status">Loading website details…</p> : null}
    {failure ? <div><p className="property-error" role="alert">{failure}</p>{!state ? <button type="button" onClick={() => { setFailure(undefined); setBusy(true); setRetry(value => value + 1); }}>Try again</button> : null}</div> : null}
    {state ? <>
      {section === null ? <div className="website-settings-index">
        <p>Manage the information published on your organisation’s website.</p>
        <div className="website-settings-index__site"><span>Public website</span><strong>{configuration.name || 'Website details'}</strong></div>
        {dirty ? <p className="website-settings-unsaved" role="status">You have unpublished changes. Open a section to review and publish them.</p> : null}
        <nav aria-label="Public website settings" className="website-settings-index__list">
          {([
            ['details', 'Website details', 'Name, description and browser colour'],
            ['social', 'Social links', `${String(configuration.socialLinks?.length ?? 0)} links`],
            ['offices', 'Offices', `${String(configuration.offices.length)} ${configuration.offices.length === 1 ? 'office' : 'offices'}`],
            ['team', 'Public team', `${String(configuration.team?.length ?? 0)} team members`],
          ] as const).map(([id, title, summary]) => <button key={id} type="button" className="website-settings-index__row" onClick={() => { chooseSection(id); }}>
            <span><strong>{title}</strong><small>{summary}</small></span><span aria-hidden="true" className="website-settings-index__arrow">›</span>
          </button>)}
        </nav>
        {saved ? <p className="property-catalogue-admin__receipt" role="status">Public website details saved.</p> : null}
      </div> : null}
      <form onSubmit={submit} aria-busy={busy} hidden={section === null} onInvalid={event => {
        const target = event.target as HTMLInputElement;
        const invalidSection = target.closest<HTMLElement>('[data-configuration-section]')?.dataset['configurationSection'] as ConfigurationSection | undefined;
        const invalidTeamKey = target.closest<HTMLElement>('[data-team-key]')?.dataset['teamKey'];
        const invalidOfficeKey = target.closest<HTMLElement>('[data-office-key]')?.dataset['officeKey'];
        const invalidSocialIndex = target.closest<HTMLElement>('[data-social-index]')?.dataset['socialIndex'];
        if ((invalidSection && invalidSection !== section) || (invalidTeamKey && invalidTeamKey !== activeTeamKey)
          || (invalidOfficeKey && invalidOfficeKey !== activeOfficeKey)
          || (invalidSocialIndex !== undefined && Number(invalidSocialIndex) !== activeSocialIndex)) {
          event.preventDefault();
          if (!handlingInvalid.current) {
            handlingInvalid.current = true;
            if (invalidSection) chooseSection(invalidSection);
            if (invalidTeamKey) setActiveTeamKey(invalidTeamKey);
            if (invalidOfficeKey) setActiveOfficeKey(invalidOfficeKey);
            if (invalidSocialIndex !== undefined) setActiveSocialIndex(Number(invalidSocialIndex));
            requestAnimationFrame(() => { handlingInvalid.current = false; target.focus(); target.reportValidity(); });
          }
        }
      }}><fieldset disabled={busy} className="website-edit-fields">
      <button type="button" data-office-back className="text-button website-settings-back" onClick={() => { chooseSection(null); }}>‹ All website settings</button>
      <div className="website-settings-editor" data-configuration-section="details" hidden={section !== 'details'}>
      <h3>Website details</h3><p>These details are published on your organisation’s website.</p>
      <label>Website name
        <input required maxLength={120} value={configuration.name}
          onChange={event => { setConfiguration(current => ({ ...current, name: event.target.value })); setConfirmed(false); setSaved(false); }} />
      </label>
      <label><span>Legal name <span className="muted">(optional)</span></span>
        <input maxLength={200} value={configuration.legalName ?? ''}
          onChange={event => { const value = event.target.value; setConfiguration(current => ({ ...current,
            ...(value ? { legalName: value } : { legalName: undefined }) })); setConfirmed(false); setSaved(false); }} />
      </label>
      <label><span>Description <span className="muted">(optional)</span></span>
        <textarea maxLength={1000} value={configuration.description ?? ''}
          onChange={event => { const value = event.target.value; setConfiguration(current => ({ ...current,
            ...(value ? { description: value } : { description: undefined }) })); setConfirmed(false); setSaved(false); }} />
      </label>
      <label><span>Browser theme colour <span className="muted">(optional, hexadecimal)</span></span>
        <input maxLength={7} pattern="#[0-9A-Fa-f]{6}" placeholder="#006633" value={configuration.accent ?? ''}
          onChange={event => { const value = event.target.value; setConfiguration(current => ({ ...current,
            ...(value ? { accent: value } : { accent: undefined }) })); setConfirmed(false); setSaved(false); }} />
      </label>
      </div>
      <section className="website-settings-editor" data-configuration-section="social" hidden={section !== 'social'} aria-labelledby="public-social-title"><h3 id="public-social-title">Social links</h3>
        <p>Choose which social profiles appear on your public website.</p>
        {activeSocialIndex === null ? <div className="website-configuration-list">
          {(configuration.socialLinks ?? []).length === 0 ? <p>No social links added yet.</p> : null}
          {(configuration.socialLinks ?? []).map((link, index) => <button key={String(index)} type="button" className="website-configuration-list__row" onClick={() => { setActiveSocialIndex(index); }}>
            <span><strong>{link.label || 'New social link'}</strong><small>{link.url || 'Add a web address'}</small></span><span aria-hidden="true">›</span>
          </button>)}
          {(configuration.socialLinks?.length ?? 0) < 10 ? <button type="button" className="website-configuration-list__add" onClick={() => {
            const index = configuration.socialLinks?.length ?? 0;
            setConfiguration(current => ({ ...current, socialLinks: [...(current.socialLinks ?? []), { label: '', url: '' }] }));
            setActiveSocialIndex(index); setConfirmed(false); setSaved(false);
          }}>+ Add social link</button> : null}
        </div> : null}
        {(configuration.socialLinks ?? []).map((link, index) => <div className="website-configuration-editor" data-social-index={String(index)} hidden={activeSocialIndex !== index} key={String(index)}>
          <button type="button" className="text-button website-configuration-editor__back" onClick={() => { setActiveSocialIndex(null); }}>‹ All social links</button>
          <h4>{link.label || 'New social link'}</h4>
          <label>Label<input required maxLength={80} value={link.label} onChange={event => {
            const label = event.currentTarget.value;
            setConfiguration(current => ({ ...current, socialLinks: (current.socialLinks ?? []).map((item, i) => i === index ? { ...item, label } : item) })); setConfirmed(false); setSaved(false);
          }} /></label>
          <label>HTTPS address<input required type="url" maxLength={2048} pattern="https://.*" value={link.url} onChange={event => {
            const url = event.currentTarget.value;
            setConfiguration(current => ({ ...current, socialLinks: (current.socialLinks ?? []).map((item, i) => i === index ? { ...item, url } : item) })); setConfirmed(false); setSaved(false);
          }} /></label>
          <button type="button" className="website-configuration-editor__done" onClick={() => { setActiveSocialIndex(null); }}>Return to social links</button>
          <button type="button" className="text-button website-configuration-editor__remove" onClick={() => { setConfiguration(current => {
            const links = (current.socialLinks ?? []).filter((_, i) => i !== index);
            return { ...current, socialLinks: links.length ? links : undefined };
          }); setActiveSocialIndex(null); setConfirmed(false); setSaved(false); }}>Remove social link</button>
        </div>)}
      </section>
      <section className="property-website-configuration__offices website-settings-editor" data-configuration-section="offices" hidden={section !== 'offices'} aria-labelledby="public-offices-title">
        <h3 id="public-offices-title">Public offices</h3>
        <p>These are the offices customers can see and contact.</p>
        {activeOfficeKey === null ? <div className="website-configuration-list">
          {configuration.offices.map((office, index) => <button key={officeKeys[index]} type="button" className="website-configuration-list__row" onClick={() => { setActiveOfficeKey(officeKeys[index] ?? null); }}>
            <span><strong>{office.name || 'New office'}</strong><small>{office.address || 'Add an address'}</small></span><span aria-hidden="true">›</span>
          </button>)}
          {configuration.offices.length < 20 ? <button type="button" className="website-configuration-list__add" onClick={() => {
            const key = `public-office-row-${String(nextOfficeKey.current++)}`;
            setConfiguration(current => ({ ...current, offices: [...current.offices, blankOffice(current.offices)] }));
            setOfficeKeys(current => [...current, key]); setActiveOfficeKey(key); setConfirmed(false); setSaved(false);
          }}>+ Add office</button> : null}
        </div> : null}
        {configuration.offices.map((office, index) => <div className="website-configuration-editor website-office-editor" data-office-key={officeKeys[index]} hidden={activeOfficeKey !== officeKeys[index]} key={officeKeys[index]}>
          <button type="button" className="text-button website-configuration-editor__back" onClick={() => { setActiveOfficeKey(null); }}>‹ All offices</button>
          <h4>{office.name || 'New office'}</h4>
          <label>Name
            <input required maxLength={120} value={office.name}
              onChange={event => { patchOffice(index, { name: event.target.value }); }} />
          </label>
          <label>Address
            <textarea required maxLength={500} value={office.address}
              onChange={event => { patchOffice(index, { address: event.target.value }); }} />
          </label>
          <label><span>Telephone <span className="muted">(optional)</span></span>
            <input maxLength={100} pattern={'\\+?(?:[(). \\-]*[0-9]){7,15}[(). \\-]*'}
              title="Use 7 to 15 digits with spaces or + ( ) . -"
              value={office.telephone ?? ''}
              onChange={event => { patchOffice(index, { telephone: event.target.value || undefined }); }} />
          </label>
          <label><span>Email <span className="muted">(optional)</span></span>
            <input type="email" maxLength={320} value={office.email ?? ''}
              onChange={event => { patchOffice(index, { email: event.target.value || undefined }); }} />
          </label>
          <fieldset><legend>Opening hours</legend><p>Days without hours are shown as closed. Times are local to Ireland.</p>
            {weekdays.map((day, dayIndex) => {
              const entry = office.openingHours?.week.find(item => item.day === dayIndex);
              const patchDay = (next: { readonly day: number; readonly open: string; readonly close: string } | undefined) => {
                const week = (office.openingHours?.week ?? []).filter(item => item.day !== dayIndex);
                if (next) week.push(next);
                patchOffice(index, { openingHours: { ...office.openingHours, week: week.sort((a, b) => a.day - b.day) } });
              };
              return <div key={day}><label><input type="checkbox" checked={entry !== undefined} onChange={event => {
                patchDay(event.currentTarget.checked ? { day: dayIndex, open: '09:00', close: '17:00' } : undefined);
              }} /> {day}</label>
                {entry ? <><label>Opens<input required type="time" value={entry.open} onChange={event => { patchDay({ ...entry, open: event.currentTarget.value }); }} /></label>
                  <label>Closes<input required type="time" min={entry.open} value={entry.close} onChange={event => { patchDay({ ...entry, close: event.currentTarget.value }); }} /></label></> : null}
              </div>;
            })}
            <label><span>Opening hours note <span className="muted">(optional)</span></span><textarea maxLength={500} value={office.openingHours?.note ?? ''} onChange={event => {
              patchOffice(index, { openingHours: { week: office.openingHours?.week ?? [], note: event.currentTarget.value || undefined } });
            }} /></label>
            {office.openingHours ? <button type="button" className="text-button" onClick={() => { patchOffice(index, { openingHours: undefined }); }}>Remove opening hours</button> : null}
          </fieldset>
          <button type="button" className="website-configuration-editor__done" onClick={() => { setActiveOfficeKey(null); }}>Return to offices</button>
          {configuration.offices.length > 1 ? <button type="button" className="text-button website-configuration-editor__remove"
            onClick={() => { setConfiguration(current => ({ ...current,
              offices: current.offices.filter((_, position) => position !== index),
              ...(current.team === undefined ? {} : { team: current.team.map(member => member.officeId === office.id
                ? { ...member, officeId: undefined } : member) }),
            }));
              setOfficeKeys(current => current.filter((_, position) => position !== index)); setActiveOfficeKey(null); setConfirmed(false); setSaved(false); }}>
            Remove office
          </button> : null}
        </div>)}
      </section>
      <section className="property-website-configuration__team website-settings-editor" data-configuration-section="team" hidden={section !== 'team'} aria-labelledby="public-team-title">
        <h3 id="public-team-title">Public team</h3>
        <p>Add only people who have been reviewed for publication. Private DSH memberships are never added automatically.</p>
        {activeTeamKey === null ? <div className="website-team-list">
          {(configuration.team ?? []).length === 0 ? <p>No team members added yet.</p> : null}
          {(configuration.team ?? []).map((member, index) => <button key={teamKeys[index]} type="button" className="website-team-list__row" onClick={() => { setActiveTeamKey(teamKeys[index] ?? null); }}>
            <span><strong>{member.name || 'New team member'}</strong><small>{member.title || 'Add a public title'}</small></span><span aria-hidden="true">›</span>
          </button>)}
          {(configuration.team?.length ?? 0) < 100 ? <button type="button" className="website-team-list__add" onClick={() => {
            const key = `public-team-row-${String(nextTeamKey.current++)}`;
            setConfiguration(current => ({ ...current, team: [...(current.team ?? []), blankTeamMember(current.team ?? [])] }));
            setTeamKeys(current => [...current, key]); setActiveTeamKey(key); setConfirmed(false); setSaved(false);
          }}>+ Add team member</button> : null}
        </div> : null}
        {(configuration.team ?? []).map((member, index) => <div className="website-team-editor" key={teamKeys[index]} data-team-key={teamKeys[index]} hidden={activeTeamKey !== teamKeys[index]}>
          <button type="button" className="text-button website-team-editor__back" onClick={() => { setActiveTeamKey(null); }}>‹ All team members</button>
          <h4>{member.name || 'New team member'}</h4>
          <label>Name
            <input required maxLength={120} value={member.name}
              onChange={event => { patchTeamMember(index, { name: event.target.value }); }} />
          </label>
          <label><span>Public title <span className="muted">(optional)</span></span>
            <input maxLength={160} value={member.title ?? ''}
              onChange={event => { patchTeamMember(index, { title: event.target.value || undefined }); }} />
          </label>
          <label><span>Office <span className="muted">(optional)</span></span>
            <select value={member.officeId ?? ''}
              onChange={event => { patchTeamMember(index, { officeId: event.target.value || undefined }); }}>
              <option value="">No office shown</option>
              {configuration.offices.map(office => <option key={office.id} value={office.id}>{office.name}</option>)}
            </select>
          </label>
          <label><span>Telephone <span className="muted">(optional)</span></span>
            <input maxLength={100} pattern={'\\+?(?:[(). \\-]*[0-9]){7,15}[(). \\-]*'}
              title="Use 7 to 15 digits with spaces or + ( ) . -"
              value={member.telephone ?? ''}
              onChange={event => { patchTeamMember(index, { telephone: event.target.value || undefined }); }} />
          </label>
          <label><span>Email <span className="muted">(optional)</span></span>
            <input type="email" maxLength={320} value={member.email ?? ''}
              onChange={event => { patchTeamMember(index, { email: event.target.value || undefined }); }} />
          </label>
          <button type="button" className="website-team-editor__done" onClick={() => { setActiveTeamKey(null); }}>Return to team</button>
          <button type="button" className="text-button website-team-editor__remove"
            onClick={() => { setConfiguration(current => {
              const team = (current.team ?? []).filter((_, position) => position !== index);
              return { ...current, ...(team.length ? { team } : { team: undefined }) };
            }); setTeamKeys(current => current.filter((_, position) => position !== index));
            setActiveTeamKey(null); setConfirmed(false); setSaved(false); }}>
            Remove team member
          </button>
        </div>)}
      </section>
      <div className="website-settings-publish"><p className="website-settings-publish__state" role="status">{dirty ? 'Changes are not published.' : 'Public website details are up to date.'}</p><label className="property-catalogue-admin__confirmation">
        <input type="checkbox" checked={confirmed} disabled={busy}
          onChange={event => { setConfirmed(event.currentTarget.checked); }} />
        I reviewed these public details and want to publish them for this organisation’s website
      </label>
      <button type="submit" disabled={busy || !confirmed || !dirty}>{busy ? 'Publishing…' : 'Publish website details'}</button></div>
      {saved ? <p className="property-catalogue-admin__receipt" role="status">Public website details saved.</p> : null}
    </fieldset></form></> : null}
  </section>;
}
