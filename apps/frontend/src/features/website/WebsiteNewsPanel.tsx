import { useEffect, useRef, useState, type ChangeEvent, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import {
  loadWebsiteNews,
  publishWebsiteNews,
  saveWebsiteNewsDraft,
  unpublishWebsiteNews,
  uploadWebsiteNewsMedia,
  type WebsiteNewsArticle,
  type WebsiteNewsBlock,
  type WebsiteNewsContent,
  type WebsiteNewsState,
} from '../../adapters/website-news-client.js';
import { errorMessage } from '../../shared/Status.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { WebsiteNewsPreview } from './EditorialPreview.js';

function todaySeconds(): number {
  const date = new Date();
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 1_000);
}
function dateValue(seconds: number): string {
  return new Date(seconds * 1_000).toISOString().slice(0, 10);
}
function dateSeconds(value: string): number {
  return Math.floor(new Date(`${value}T00:00:00.000Z`).getTime() / 1_000);
}
function blankContent(): WebsiteNewsContent {
  return { kind: 'news', title: '', summary: '', sourcePublishedAt: todaySeconds(),
    blocks: [{ type: 'paragraph', text: '' }] };
}
export function websiteNewsSlug(value: string): string {
  return value.toLocaleLowerCase('en-IE').normalize('NFKD').replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 80).replace(/-$/u, '');
}
function replaceArticle(state: WebsiteNewsState, article: WebsiteNewsArticle): WebsiteNewsState {
  return { ...state, articles: [...state.articles.filter(candidate => candidate.slug !== article.slug), article]
    .sort((left, right) => left.slug.localeCompare(right.slug)) };
}
function changedBlock(block: WebsiteNewsBlock, type: WebsiteNewsBlock['type']): WebsiteNewsBlock {
  if (type === 'paragraph') return { type, text: block.text };
  return { type, level: 2, text: block.text };
}
function withoutHeroImage(content: WebsiteNewsContent): WebsiteNewsContent {
  return { kind: content.kind, title: content.title, summary: content.summary,
    sourcePublishedAt: content.sourcePublishedAt, blocks: content.blocks };
}
async function fileDigest(file: File): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function WebsiteNewsPublicationControls(props: {
  readonly article: WebsiteNewsArticle;
  readonly busy: boolean;
  readonly dirty: boolean;
  readonly publishConfirmed: boolean;
  readonly removeConfirmed: boolean;
  readonly onPublishConfirmed: (value: boolean) => void;
  readonly onRemoveConfirmed: (value: boolean) => void;
  readonly onPublish: () => void;
  readonly onUnpublish: () => void;
}) {
  return <>
    <p className="property-website-pages__version">Latest draft: version {String(props.article.latestVersion.version)}.
      {props.article.publishedVersionId === props.article.latestVersion.id ? ' This version is published.'
        : props.article.publishedVersionId ? ' An earlier version is live.' : ' No version is published.'}</p>
    <label className="property-catalogue-admin__confirmation">
      <input type="checkbox" checked={props.publishConfirmed} disabled={props.busy || props.dirty}
        onChange={event => { props.onPublishConfirmed(event.currentTarget.checked); }} />
      I reviewed the saved News draft and want to publish it on the consumer website
    </label>
    <button type="button" disabled={props.busy || props.dirty || !props.publishConfirmed} onClick={props.onPublish}>
      {props.busy ? 'Publishing…' : 'Publish saved draft'}
    </button>
    {props.article.publishedVersionId ? <>
      <label className="property-catalogue-admin__confirmation">
        <input type="checkbox" checked={props.removeConfirmed} disabled={props.busy || props.dirty}
          onChange={event => { props.onRemoveConfirmed(event.currentTarget.checked); }} />
        I understand this will immediately remove the published article from the consumer website
      </label>
      <button type="button" className="text-button" disabled={props.busy || props.dirty || !props.removeConfirmed}
        onClick={props.onUnpublish}>Remove published article from website</button>
    </> : null}
  </>;
}

export function WebsiteNewsPanel({ client, publicOrigin }: { readonly client: OfficeClient; readonly publicOrigin: string | null }) {
  const [state, setState] = useState<WebsiteNewsState>();
  const [retry, setRetry] = useState(0);
  const [selectedSlug, setSelectedSlug] = useState('');
  const [articleQuery, setArticleQuery] = useState('');
  const [slug, setSlug] = useState('');
  const [content, setContent] = useState<WebsiteNewsContent>(blankContent);
  const [busy, setBusy] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [removeConfirmed, setRemoveConfirmed] = useState(false);
  const [message, setMessage] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const operation = useRef<{ signature: string; key: string } | undefined>(undefined);
  const uploadOperations = useRef(new Map<string, string>());
  const [pendingSelection, setPendingSelection] = useState<string>();
  const [preview, setPreview] = useState(false);
  const article = state?.articles.find(candidate => candidate.slug === selectedSlug);
  const visibleArticles = state?.articles.filter(candidate => candidate.latestVersion.content.title
    .toLocaleLowerCase('en-IE').includes(articleQuery.trim().toLocaleLowerCase('en-IE'))) ?? [];
  const heroImage = content.heroImage;

  useEffect(() => {
    const controller = new AbortController();
    loadWebsiteNews(client)
      .then(value => { if (!controller.signal.aborted) setState(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setFailure(errorMessage(error)); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => { controller.abort(); };
  }, [client, retry]);

  const change = (value: WebsiteNewsContent) => {
    setContent(value); setDirty(true); setConfirmed(false); setRemoveConfirmed(false); setMessage(undefined);
  };
  const choose = (value: string) => {
    const selected = state?.articles.find(candidate => candidate.slug === value);
    setSelectedSlug(value); setSlug(selected?.slug ?? ''); setContent(selected?.latestVersion.content ?? blankContent());
    setDirty(false); setConfirmed(false); setRemoveConfirmed(false); setFailure(undefined); setMessage(undefined); setPreview(false);
  };
  const patchBlock = (index: number, value: WebsiteNewsBlock) => {
    change({ ...content, blocks: content.blocks.map((block, position) => position === index ? value : block) });
  };
  const uploadImage = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!state || !file || busy) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size < 1 || file.size > 2 * 1024 * 1024) {
      setFailure('Choose a JPEG, PNG or WebP image no larger than 2 MiB.');
      return;
    }
    setBusy(true); setFailure(undefined); setMessage(undefined);
    fileDigest(file).then(digest => {
      const signature = JSON.stringify([state.siteId, file.type, file.size, digest]);
      const uploadOperation = uploadOperations.current.get(signature) ?? crypto.randomUUID();
      uploadOperations.current.set(signature, uploadOperation);
      return uploadWebsiteNewsMedia(client, state.siteId, file, uploadOperation)
        .then(media => ({ signature, media }));
    })
      .then(({ signature, media }) => {
        uploadOperations.current.delete(signature);
        change({ ...content, heroImage: { mediaId: media.id, alt: '' } });
        setMessage('News image uploaded privately. Add meaningful alt text, then save the draft to attach it.');
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  const save = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!state || busy) return;
    const snapshot = content, articleSlug = slug;
    const signature = JSON.stringify(['draft', state.siteId, articleSlug, article?.revision ?? null, snapshot]);
    if (operation.current?.signature !== signature) operation.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setFailure(undefined); setMessage(undefined);
    saveWebsiteNewsDraft(client, state.siteId, articleSlug, article?.revision ?? null, snapshot, operation.current.key)
      .then(saved => {
        operation.current = undefined;
        setState(current => current ? replaceArticle(current, saved) : current);
        setSelectedSlug(saved.slug); setSlug(saved.slug); setContent(saved.latestVersion.content);
        setDirty(false); setConfirmed(false); setRemoveConfirmed(false);
        setMessage('News draft saved. Review it, then confirm publication when it is ready.');
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  const publish = () => {
    if (!state || !article || dirty || !confirmed || busy) return;
    const signature = JSON.stringify(['publish', article.id, article.revision, article.latestVersion.id]);
    if (operation.current?.signature !== signature) operation.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setFailure(undefined); setMessage(undefined);
    publishWebsiteNews(client, article, operation.current.key)
      .then(published => {
        operation.current = undefined;
        setState(current => current ? replaceArticle(current, published) : current);
        setConfirmed(false); setRemoveConfirmed(false); setMessage('News article published to the consumer website.');
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  const unpublish = () => {
    if (!state || !article?.publishedVersionId || dirty || !removeConfirmed || busy) return;
    const signature = JSON.stringify(['unpublish', article.id, article.revision]);
    if (operation.current?.signature !== signature) operation.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setFailure(undefined); setMessage(undefined);
    unpublishWebsiteNews(client, article, operation.current.key)
      .then(unpublished => {
        operation.current = undefined;
        setState(current => current ? replaceArticle(current, unpublished) : current);
        setConfirmed(false); setRemoveConfirmed(false);
        setMessage('News article removed from the consumer website. Its immutable drafts remain in DSH.');
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  const loadMore = () => {
    if (!state?.nextCursor || busy) return;
    setBusy(true); setFailure(undefined);
    loadWebsiteNews(client, state.nextCursor)
      .then(next => {
        if (next.siteId !== state.siteId) throw new Error('The website News response belongs to another site.');
        setState(current => current ? { siteId: current.siteId,
          articles: [...current.articles, ...next.articles.filter(articleItem =>
            !current.articles.some(existing => existing.slug === articleItem.slug))], nextCursor: next.nextCursor } : current);
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };

  return <section className="property-catalogue-admin property-website-pages property-website-news">
    {busy && !state ? <p role="status">Loading News articles…</p> : null}
    {failure ? <div><p className="property-error" role="alert">{failure}</p>{!state ? <button type="button" onClick={() => { setFailure(undefined); setBusy(true); setRetry(value => value + 1); }}>Try again</button> : null}</div> : null}
    {state ? <form onSubmit={save} aria-busy={busy}><fieldset disabled={busy} className="website-edit-fields">
      <div className="website-editor-toolbar">
        <div><span className="website-editor-toolbar__eyebrow">News editor</span>
          <strong>{article?.latestVersion.content.title || 'New article'}</strong>
          <span>{article ? article.publishedVersionId === article.latestVersion.id ? `Published${dirty ? ' · Unsaved changes' : ''}` : `Saved draft${dirty ? ' · Unsaved changes' : ''}` : dirty ? 'Unsaved changes' : 'Not saved yet'}</span>
        </div>
        <button type="button" className="secondary" aria-current={selectedSlug === '' ? 'page' : undefined}
          onClick={() => { if (dirty) setPendingSelection(''); else choose(''); }}>New article</button>
      </div>
      {state.articles.length > 0 ? <section className="website-article-picker" aria-labelledby="website-article-picker-title">
        <div><h3 id="website-article-picker-title">Saved articles</h3><label>Search articles
          <input type="search" value={articleQuery} onChange={event => { setArticleQuery(event.target.value); }} />
        </label></div>
        {visibleArticles.length > 0 ? <div className="website-content-picker">
          {visibleArticles.map(item => <button type="button" key={item.id} aria-current={selectedSlug === item.slug ? 'page' : undefined}
            onClick={() => { if (dirty) setPendingSelection(item.slug); else choose(item.slug); }}>
            <span>{item.latestVersion.content.title}</span>
            <small>{item.publishedVersionId === item.latestVersion.id ? 'Published' : item.publishedVersionId ? 'Draft updated' : 'Draft only'}{selectedSlug === item.slug && dirty ? ' · Unsaved changes' : ''}</small>
          </button>)}
        </div> : <p className="website-editor-help">No saved articles match that search.</p>}
        {state.nextCursor ? <div className="website-article-picker__more"><p className="website-editor-help">Search covers the articles loaded so far.</p><button type="button" className="text-button" disabled={busy} onClick={loadMore}>Load more articles</button></div> : null}
      </section> : null}
      <p className="website-editor-help">Write in plain text. Save a private draft to preview it before publishing.</p>
      <label>Title
        <input required maxLength={160} value={content.title} onChange={event => {
          const title = event.target.value;
          const shouldSuggestSlug = !article && (slug.length === 0 || slug === websiteNewsSlug(content.title));
          change({ ...content, title });
          if (shouldSuggestSlug) setSlug(websiteNewsSlug(title));
        }} />
      </label>
      <label>Summary
        <textarea required maxLength={320} value={content.summary} onChange={event => { change({ ...content, summary: event.target.value }); }} />
      </label>
      <div className="website-editor-metadata"><label>URL slug
          <input required maxLength={80} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" value={slug} disabled={Boolean(article)}
            placeholder="local-market-update" onChange={event => { setSlug(event.target.value); setDirty(true); }} />
        </label>
        <label>Original publication date
          <input required type="date" max={dateValue(todaySeconds())} value={dateValue(content.sourcePublishedAt)}
            onChange={event => { if (event.target.value) change({ ...content, sourcePublishedAt: dateSeconds(event.target.value) }); }} />
        </label></div>
      <fieldset>
        <legend>Hero image</legend>
        <p>Optional. JPEG, PNG or WebP, no more than 2 MiB or 3,840 pixels in either direction.</p>
        <label>Upload image
          <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={uploadImage} />
        </label>
        {heroImage ? <>
          <label>Image alt text
            <input required maxLength={300} value={heroImage.alt} onChange={event => {
              change({ ...content, heroImage: { mediaId: heroImage.mediaId, alt: event.target.value } });
            }} />
          </label>
          <button type="button" className="text-button" disabled={busy} onClick={() => {
            change(withoutHeroImage(content));
          }}>Remove image from this draft</button>
        </> : null}
      </fieldset>
      <section className="property-website-pages__sections" aria-labelledby="website-news-blocks-title">
        <h3 id="website-news-blocks-title">Article content</h3>
        {content.blocks.map((block, index) => <fieldset key={String(index)}>
          <legend>Block {String(index + 1)}</legend>
          <label>Type
            <select value={block.type} onChange={event => {
              patchBlock(index, changedBlock(block, event.target.value === 'heading' ? 'heading' : 'paragraph'));
            }}>
              <option value="paragraph">Paragraph</option><option value="heading">Heading</option>
            </select>
          </label>
          {block.type === 'heading' ? <label>Heading level
            <select value={block.level} onChange={event => {
              patchBlock(index, { ...block, level: event.target.value === '3' ? 3 : 2 });
            }}><option value="2">Section heading</option><option value="3">Subheading</option></select>
          </label> : null}
          <label>{block.type === 'heading' ? 'Heading' : 'Paragraph'}
            {block.type === 'heading'
              ? <input required maxLength={160} value={block.text} onChange={event => { patchBlock(index, { ...block, text: event.target.value }); }} />
              : <textarea required maxLength={2_000} value={block.text} onChange={event => { patchBlock(index, { ...block, text: event.target.value }); }} />}
          </label>
          {content.blocks.length > 1 ? <button type="button" className="text-button" onClick={() => {
            change({ ...content, blocks: content.blocks.filter((_, position) => position !== index) });
          }}>Remove block</button> : null}
        </fieldset>)}
        {content.blocks.length < 100 ? <div className="property-website-news__add-blocks">
          <button type="button" className="text-button" onClick={() => {
            change({ ...content, blocks: [...content.blocks, { type: 'paragraph', text: '' }] });
          }}>Add paragraph</button>
          <button type="button" className="text-button" onClick={() => {
            change({ ...content, blocks: [...content.blocks, { type: 'heading', level: 2, text: '' }] });
          }}>Add heading</button>
        </div> : null}
      </section>
      <div className="website-editor-actions"><button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save News draft'}</button>
        {article ? <button type="button" className="secondary" onClick={() => { setPreview(value => !value); }}>{preview ? 'Hide preview' : 'Preview saved draft'}</button> : null}
        {article?.publishedVersionId && publicOrigin ? <a href={`${publicOrigin}/news/${article.slug}`} target="_blank" rel="noreferrer">View live article</a> : null}
      </div>
      {article ? <WebsiteNewsPublicationControls article={article} busy={busy} dirty={dirty}
        publishConfirmed={confirmed} removeConfirmed={removeConfirmed}
        onPublishConfirmed={setConfirmed} onRemoveConfirmed={setRemoveConfirmed}
        onPublish={publish} onUnpublish={unpublish} /> : null}
      {article && preview ? <WebsiteNewsPreview article={article} /> : null}
      {message ? <p className="property-catalogue-admin__receipt" role="status">{message}</p> : null}
    </fieldset></form> : null}
    <ConfirmDialog open={pendingSelection !== undefined} title="Discard unsaved changes?" confirmLabel="Discard changes" destructive
      onClose={() => { setPendingSelection(undefined); }} onConfirm={() => { if (pendingSelection !== undefined) choose(pendingSelection); setPendingSelection(undefined); }}>
      <p>Save your draft first if you want to keep these changes.</p>
    </ConfirmDialog>
  </section>;
}
