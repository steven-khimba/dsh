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
  const [pendingSelection, setPendingSelection] = useState<WebsitePageIdentity>();
  const [preview, setPreview] = useState(false);
  const page = state?.pages.find(candidate => candidate.slug === selected.slug);
  useEffect(() => {
    const controller = new AbortController();
    loadWebsitePages(client)
      .then(value => { if (!controller.signal.aborted) {
        setState(value);
        const loaded = value.pages.find(candidate => candidate.slug === websitePageIdentities[0].slug);
        const initialContent = loaded?.latestVersion.content ?? blankContent(websitePageIdentities[0]);
        setContent(initialContent); setCopyDrafts(sectionDrafts(initialContent));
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
    {state ? <form onSubmit={save} aria-busy={busy}><fieldset disabled={busy} className="website-edit-fields">
      <div className="website-editor-toolbar">
        <div><span className="website-editor-toolbar__eyebrow">Editing page</span>
          <strong>{selected.label}</strong>
          <span>{websitePageStatus(page)}{dirty ? ' · Unsaved changes' : ''}</span>
        </div>
      </div>
      <nav className="website-content-picker" aria-label="Website pages">
        {websitePageIdentities.map(identity => {
          const candidate = state.pages.find(item => item.slug === identity.slug);
          return <button type="button" key={identity.slug} aria-current={selected.slug === identity.slug ? 'page' : undefined}
            onClick={() => { if (dirty) setPendingSelection(identity); else choose(identity); }}>
            <span>{identity.label}</span><small>{websitePageStatus(candidate)}{selected.slug === identity.slug && dirty ? ' · Unsaved changes' : ''}</small>
          </button>;
        })}
      </nav>
      <p className="website-editor-help">Write the page as plain text. Save a private draft to preview it before publishing.</p>
      <label>Page title
        <input required maxLength={160} value={content.title} onChange={event => { change({ ...content, title: event.target.value }); }} />
      </label>
      <label>Search description <span className="muted">(optional)</span>
        <textarea maxLength={320} value={content.description ?? ''} onChange={event => {
          change(withDescription(content, event.target.value));
        }} />
      </label>
      {selected.type === 'legal' ? <WebsiteLegalResourcesFields content={content} onChange={change} /> : null}
      <section className="property-website-pages__sections" aria-labelledby="website-page-sections-title">
        <h3 id="website-page-sections-title">Page sections</h3>
        {content.sections.map((section, index) => <fieldset key={section.id}>
          <legend>Section {String(index + 1)}</legend>
          <label>Heading
            <input required maxLength={160} value={section.heading}
              onChange={event => { patchSection(index, { heading: event.target.value }); }} />
          </label>
          <label>Copy <span className="muted">(leave a blank line between paragraphs)</span>
            <textarea required maxLength={20 * 2_000} value={copyDrafts[section.id] ?? ''}
              onChange={event => {
                setCopyDrafts(current => ({ ...current, [section.id]: event.target.value }));
                setDirty(true); setConfirmed(false); setMessage(undefined);
              }} />
          </label>
          {content.sections.length > 1 ? <button type="button" className="text-button" onClick={() => {
            setCopyDrafts(current => Object.fromEntries(Object.entries(current).filter(([id]) => id !== section.id)));
            change({ ...content, sections: content.sections.filter((_, position) => position !== index) });
          }}>Remove section</button> : null}
        </fieldset>)}
        {content.sections.length < 20 ? <button type="button" className="text-button" onClick={() => {
          const id = nextSectionId(content.sections);
          setCopyDrafts(current => ({ ...current, [id]: '' }));
          change({ ...content, sections: [...content.sections, { id, heading: '', body: [''] }] });
        }}>Add section</button> : null}
      </section>
      <div className="website-editor-actions"><button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save draft'}</button>
      {page ? <>
        <p className="property-website-pages__version">Latest draft: version {String(page.latestVersion.version)}.
          {page.publishedVersionId === page.latestVersion.id ? ' This version is published.'
            : page.publishedVersionId ? ' An earlier version is live.' : ' No version is published.'}</p>
        <button type="button" className="secondary" onClick={() => { setPreview(value => !value); }}>{preview ? 'Hide preview' : 'Preview saved draft'}</button>
        {page.publishedVersionId && publicOrigin ? <a href={`${publicOrigin}/${selected.slug}`} target="_blank" rel="noreferrer">View live page</a> : null}
      </> : null}</div>
      {page && preview ? <WebsitePagePreview page={page} /> : null}
      {page ? <>
        <label className="property-catalogue-admin__confirmation">
          <input type="checkbox" checked={confirmed} disabled={busy || dirty}
            onChange={event => { setConfirmed(event.currentTarget.checked); }} />
          I reviewed the saved draft and want to publish it on the consumer website
        </label>
        <button type="button" disabled={busy || dirty || !confirmed} onClick={publish}>{busy ? 'Publishing…' : 'Publish saved draft'}</button>
      </> : null}
      {message ? <p className="property-catalogue-admin__receipt" role="status">{message}</p> : null}
    </fieldset></form> : null}
    <ConfirmDialog open={pendingSelection !== undefined} title="Discard unsaved changes?" confirmLabel="Discard changes" destructive
      onClose={() => { setPendingSelection(undefined); }} onConfirm={() => { if (pendingSelection) choose(pendingSelection); setPendingSelection(undefined); }}>
      <p>Save your draft first if you want to keep these changes.</p>
    </ConfirmDialog>
  </section>;
}
