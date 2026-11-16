import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import {
  loadWebsitePages,
  publishWebsitePage,
  saveWebsitePageDraft,
  websitePageIdentities,
  websiteOfficialLegalLinks,
  type WebsitePage,
  type WebsitePageContent,
  type WebsitePageIdentity,
  type WebsiteOfficialLegalLink,
  type WebsitePageSection,
  type WebsitePagesState,
} from '../../adapters/website-pages-client.js';
import { errorMessage } from '../../shared/Status.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { WebsitePagePreview } from './EditorialPreview.js';
import './website-pages.css';

const defaultTitles: Readonly<Record<WebsitePageIdentity['slug'], string>> = {
  about: 'About us', buying: 'Buying with us', services: 'Our services',
  'privacy-policy': 'Privacy notice', 'terms-and-conditions': 'Terms and conditions',
};

function blankContent(identity: WebsitePageIdentity): WebsitePageContent {
  return { title: defaultTitles[identity.slug], sections: [{ id: 'overview', heading: 'Overview', body: [''] }] };
}

export function paragraphs(value: string): readonly string[] {
  return value.split(/\n\s*\n/gu).map(part => part.trim()).filter(Boolean);
}

function sectionDrafts(content: WebsitePageContent): Readonly<Record<string, string>> {
  return Object.fromEntries(content.sections.map(section => [section.id, section.body.join('\n\n')]));
}

function nextSectionId(sections: readonly WebsitePageSection[]): string {
  const ids = new Set(sections.map(section => section.id));
  let suffix = sections.length + 1;
  while (ids.has(`section-${String(suffix)}`)) suffix += 1;
  return `section-${String(suffix)}`;
}

function withDescription(content: WebsitePageContent, value: string): WebsitePageContent {
  if (value) return { ...content, description: value };
  const { description: _description, ...withoutDescription } = content;
  return withoutDescription;
}

function withLegalResources(
  content: WebsitePageContent,
  contactEmail: string,
  selectedLinks: ReadonlySet<WebsiteOfficialLegalLink>,
): WebsitePageContent {
  const officialLinks = websiteOfficialLegalLinks.map(link => link.id).filter(link => selectedLinks.has(link));
  if (!contactEmail && officialLinks.length === 0) {
    const { legalResources: _legalResources, ...withoutLegalResources } = content;
    return withoutLegalResources;
  }
  return { ...content, legalResources: {
    ...(contactEmail ? { contactEmail } : {}),
    ...(officialLinks.length > 0 ? { officialLinks } : {}),
  } };
}

function replacePage(state: WebsitePagesState, page: WebsitePage): WebsitePagesState {
  return { ...state, pages: [...state.pages.filter(candidate => candidate.slug !== page.slug), page]
    .sort((left, right) => left.slug.localeCompare(right.slug)) };
}

export function websitePageStatus(page: WebsitePage | undefined): string {
  if (!page) return 'Not saved';
  if (page.publishedVersionId === page.latestVersion.id) return 'Published';
  return page.publishedVersionId ? 'Draft updated' : 'Draft only';
}

export function WebsiteLegalResourcesFields(props: {
  readonly content: WebsitePageContent;
  readonly onChange: (content: WebsitePageContent) => void;
}) {
  return <fieldset>
    <legend>Official legal resources</legend>
    <p>Select only the reviewed resources that should appear with this policy. DSH stores fixed identifiers; the website owns their official labels and destinations.</p>
    <label>Privacy contact email <span className="muted">(optional)</span>
      <input type="email" maxLength={254} value={props.content.legalResources?.contactEmail ?? ''} onChange={event => {
        props.onChange(withLegalResources(props.content, event.target.value,
          new Set(props.content.legalResources?.officialLinks ?? [])));
      }} />
    </label>
    {websiteOfficialLegalLinks.map(link => <label key={link.id} className="property-catalogue-admin__confirmation">
      <input type="checkbox" checked={props.content.legalResources?.officialLinks?.includes(link.id) ?? false}
        onChange={event => {
          const links = new Set(props.content.legalResources?.officialLinks ?? []);
          if (event.currentTarget.checked) links.add(link.id); else links.delete(link.id);
          props.onChange(withLegalResources(props.content, props.content.legalResources?.contactEmail ?? '', links));
        }} />
      {link.label}
    </label>)}
  </fieldset>;
}

export function WebsitePagesPanel({ client, publicOrigin }: { readonly client: OfficeClient; readonly publicOrigin: string | null }) {
  const [state, setState] = useState<WebsitePagesState>();
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<WebsitePageIdentity>(websitePageIdentities[0]);
  const [content, setContent] = useState<WebsitePageContent>(() => blankContent(websitePageIdentities[0]));
  const [copyDrafts, setCopyDrafts] = useState<Readonly<Record<string, string>>>(() => sectionDrafts(blankContent(websitePageIdentities[0])));
  const [busy, setBusy] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const operation = useRef<{ signature: string; key: string } | undefined>(undefined);
  const handlingInvalid = useRef(false);
  const [pendingSelection, setPendingSelection] = useState<WebsitePageIdentity>();
  const [preview, setPreview] = useState(false);
  const [activeSectionId, setActiveSectionId] = useState<string | null>('overview');
  const page = state?.pages.find(candidate => candidate.slug === selected.slug);
  useEffect(() => {
    const controller = new AbortController();
    loadWebsitePages(client)
      .then(value => { if (!controller.signal.aborted) {
        setState(value);
        const loaded = value.pages.find(candidate => candidate.slug === websitePageIdentities[0].slug);
        const initialContent = loaded?.latestVersion.content ?? blankContent(websitePageIdentities[0]);
        setContent(initialContent); setCopyDrafts(sectionDrafts(initialContent));
        setActiveSectionId(initialContent.sections[0]?.id ?? null);
      } })
      .catch((error: unknown) => { if (!controller.signal.aborted) setFailure(errorMessage(error)); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => { controller.abort(); };
  }, [client, retry]);
  const change = (value: WebsitePageContent) => {
    setContent(value); setDirty(true); setConfirmed(false); setMessage(undefined);
  };
  const choose = (identity: WebsitePageIdentity) => {
    const next = state?.pages.find(candidate => candidate.slug === identity.slug);
    const nextContent = next?.latestVersion.content ?? blankContent(identity);
    setSelected(identity); setContent(nextContent); setCopyDrafts(sectionDrafts(nextContent));
    setActiveSectionId(nextContent.sections[0]?.id ?? null);
    setDirty(false); setConfirmed(false); setFailure(undefined); setMessage(undefined); setPreview(false);
  };
  const patchSection = (index: number, patch: Partial<WebsitePageSection>) => {
    change({ ...content, sections: content.sections.map((section, position) => position === index
      ? { ...section, ...patch } : section) });
  };
  const save = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!state || busy) return;
    const snapshot = { ...content, sections: content.sections.map(section => ({
      ...section, body: paragraphs(copyDrafts[section.id] ?? ''),
    })) };
    const signature = JSON.stringify(['draft', state.siteId, selected, page?.revision ?? null, snapshot]);
    if (operation.current?.signature !== signature) operation.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setFailure(undefined); setMessage(undefined);
    saveWebsitePageDraft(client, state.siteId, selected, page?.revision ?? null, snapshot, operation.current.key)
      .then(saved => {
        operation.current = undefined;
        setState(current => current ? replacePage(current, saved) : current);
        setContent(saved.latestVersion.content); setCopyDrafts(sectionDrafts(saved.latestVersion.content)); setDirty(false); setConfirmed(false);
        setMessage('Draft saved. Review it, then confirm publication when it is ready.');
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  const publish = () => {
    if (!state || !page || dirty || !confirmed || busy) return;
    const signature = JSON.stringify(['publish', page.id, page.revision, page.latestVersion.id]);
    if (operation.current?.signature !== signature) operation.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setFailure(undefined); setMessage(undefined);
    publishWebsitePage(client, page, operation.current.key)
      .then(published => {
        operation.current = undefined;
        setState(current => current ? replacePage(current, published) : current);
        setConfirmed(false); setMessage('Page published to the consumer website.');
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  return <section className="property-catalogue-admin property-website-pages">
    {busy && !state ? <p role="status">Loading website pages…</p> : null}
    {failure ? <div><p className="property-error" role="alert">{failure}</p>{!state ? <button type="button" onClick={() => { setFailure(undefined); setBusy(true); setRetry(value => value + 1); }}>Try again</button> : null}</div> : null}
    {state ? <form onSubmit={save} aria-busy={busy} onInvalid={event => {
      const target = event.target as HTMLInputElement;
      const sectionId = target.closest<HTMLElement>('[data-page-section-id]')?.dataset['pageSectionId'];
      if (sectionId && sectionId !== activeSectionId) {
        event.preventDefault();
        if (!handlingInvalid.current) {
          handlingInvalid.current = true; setActiveSectionId(sectionId);
          requestAnimationFrame(() => { handlingInvalid.current = false; target.focus(); target.reportValidity(); });
        }
      }
    }}><fieldset disabled={busy} className="website-edit-fields">
      <label className="website-page-picker">Page
        <select aria-label="Website page" value={selected.slug} onChange={event => {
          const identity = websitePageIdentities.find(item => item.slug === event.currentTarget.value);
          if (!identity || identity.slug === selected.slug) return;
          if (dirty) setPendingSelection(identity); else choose(identity);
        }}>
          {websitePageIdentities.map(identity => {
            const candidate = state.pages.find(item => item.slug === identity.slug);
            return <option key={identity.slug} value={identity.slug}>{identity.label} — {websitePageStatus(candidate)}</option>;
          })}
        </select>
      </label>
      <p className="website-editor-help" role="status">{websitePageStatus(page)}{dirty ? ' · Unsaved changes' : ''}</p>
      <section className="website-page-basics" aria-labelledby="website-page-basics-title">
      <h3 id="website-page-basics-title">Page details</h3>
      <label>Page title
        <input required maxLength={160} value={content.title} onChange={event => { change({ ...content, title: event.target.value }); }} />
      </label>
      <label><span>Search description <span className="muted">(optional)</span></span>
        <textarea maxLength={320} value={content.description ?? ''} onChange={event => {
          change(withDescription(content, event.target.value));
        }} />
      </label>
      {selected.type === 'legal' ? <WebsiteLegalResourcesFields content={content} onChange={change} /> : null}
      </section>
      <section className="property-website-pages__sections" aria-labelledby="website-page-sections-title">
        <div className="website-page-sections__heading"><div><h3 id="website-page-sections-title">Page content</h3><p>Choose a section to edit its heading and copy.</p></div>
        {content.sections.length < 20 ? <button type="button" className="text-button" onClick={() => {
          const id = nextSectionId(content.sections);
          setCopyDrafts(current => ({ ...current, [id]: '' }));
          change({ ...content, sections: [...content.sections, { id, heading: '', body: [''] }] });
          setActiveSectionId(id);
        }}>Add section</button> : null}</div>
        <nav className="website-page-section-list" aria-label="Page sections">
          {content.sections.map((section, index) => <button key={section.id} type="button"
            aria-current={activeSectionId === section.id ? 'true' : undefined}
            onClick={() => { setActiveSectionId(section.id); }}>
            <span><small>Section {String(index + 1)}</small><strong>{section.heading || 'Untitled section'}</strong></span><span aria-hidden="true">›</span>
          </button>)}
        </nav>
        {content.sections.map((section, index) => <div className="website-page-section-editor" key={section.id}
          data-page-section-id={section.id} hidden={activeSectionId !== section.id}>
          <h4>{section.heading || `Section ${String(index + 1)}`}</h4>
          <label>Heading
            <input required maxLength={160} value={section.heading}
              onChange={event => { patchSection(index, { heading: event.target.value }); }} />
          </label>
          <label><span>Copy <span className="muted">(leave a blank line between paragraphs)</span></span>
            <textarea required maxLength={20 * 2_000} value={copyDrafts[section.id] ?? ''}
              onChange={event => {
                setCopyDrafts(current => ({ ...current, [section.id]: event.target.value }));
                setDirty(true); setConfirmed(false); setMessage(undefined);
              }} />
          </label>
          {content.sections.length > 1 ? <button type="button" className="text-button" onClick={() => {
            setCopyDrafts(current => Object.fromEntries(Object.entries(current).filter(([id]) => id !== section.id)));
            change({ ...content, sections: content.sections.filter((_, position) => position !== index) });
            setActiveSectionId(content.sections.find((_, position) => position !== index)?.id ?? null);
          }}>Remove section</button> : null}
        </div>)}
      </section>
      <section className="website-page-save" aria-labelledby="website-page-save-title"><div><h3 id="website-page-save-title">Draft</h3><p>{dirty ? 'Your changes are private until you save this draft.' : page ? 'This draft is saved.' : 'Save a draft to preview and publish this page.'}</p></div>
      <div className="website-editor-actions"><button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save draft'}</button>
      {page ? <>
        <button type="button" className="secondary" onClick={() => { setPreview(value => !value); }}>{preview ? 'Hide preview' : 'Preview saved draft'}</button>
        {page.publishedVersionId && publicOrigin ? <a href={`${publicOrigin}/${selected.slug}`} target="_blank" rel="noreferrer">View live page</a> : null}
      </> : null}</div></section>
      {page && preview ? <WebsitePagePreview page={page} /> : null}
      {page ? <section className="website-page-publish" aria-labelledby="website-page-publish-title">
        <div><h3 id="website-page-publish-title">Publish</h3><p className="property-website-pages__version">Version {String(page.latestVersion.version)} · {page.publishedVersionId === page.latestVersion.id ? 'Published'
          : page.publishedVersionId ? 'An earlier version is live' : 'Not published yet'}</p></div>
        <label className="property-catalogue-admin__confirmation">
          <input type="checkbox" checked={confirmed} disabled={busy || dirty}
            onChange={event => { setConfirmed(event.currentTarget.checked); }} />
          I reviewed the saved draft and want to publish it on the consumer website
        </label>
        <button type="button" disabled={busy || dirty || !confirmed} onClick={publish}>{busy ? 'Publishing…' : 'Publish saved draft'}</button>
      </section> : null}
      {message ? <p className="property-catalogue-admin__receipt" role="status">{message}</p> : null}
    </fieldset></form> : null}
    <ConfirmDialog open={pendingSelection !== undefined} title="Discard unsaved changes?" confirmLabel="Discard changes" destructive
      onClose={() => { setPendingSelection(undefined); }} onConfirm={() => { if (pendingSelection) choose(pendingSelection); setPendingSelection(undefined); }}>
      <p>Save your draft first if you want to keep these changes.</p>
    </ConfirmDialog>
  </section>;
}
