import { useEffect, useState, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import {
  loadWebsiteNews,
  publishWebsiteNews,
  saveWebsiteNewsDraft,
  unpublishWebsiteNews,
  type WebsiteNewsArticle,
  type WebsiteNewsBlock,
  type WebsiteNewsContent,
  type WebsiteNewsState,
} from '../../adapters/website-news-client.js';
import { errorMessage } from './internal.js';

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
function replaceArticle(state: WebsiteNewsState, article: WebsiteNewsArticle): WebsiteNewsState {
  return { ...state, articles: [...state.articles.filter(candidate => candidate.slug !== article.slug), article]
    .sort((left, right) => left.slug.localeCompare(right.slug)) };
}
function changedBlock(block: WebsiteNewsBlock, type: WebsiteNewsBlock['type']): WebsiteNewsBlock {
  if (type === 'paragraph') return { type, text: block.text };
  return { type, level: 2, text: block.text };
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
      {props.article.publishedVersionId === props.article.latestVersion.id ? ' This version is published.' : ' This version is not published.'}</p>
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

export function WebsiteNewsPanel({ client }: { readonly client: OfficeClient }) {
  const [state, setState] = useState<WebsiteNewsState>();
  const [selectedSlug, setSelectedSlug] = useState('');
  const [slug, setSlug] = useState('');
  const [content, setContent] = useState<WebsiteNewsContent>(blankContent);
  const [busy, setBusy] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [removeConfirmed, setRemoveConfirmed] = useState(false);
  const [message, setMessage] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const article = state?.articles.find(candidate => candidate.slug === selectedSlug);

  useEffect(() => {
    const controller = new AbortController();
    loadWebsiteNews(client)
      .then(value => { if (!controller.signal.aborted) setState(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setFailure(errorMessage(error)); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => { controller.abort(); };
  }, [client]);

  const change = (value: WebsiteNewsContent) => {
    setContent(value); setDirty(true); setConfirmed(false); setRemoveConfirmed(false); setMessage(undefined);
  };
  const choose = (value: string) => {
    const selected = state?.articles.find(candidate => candidate.slug === value);
    setSelectedSlug(value); setSlug(selected?.slug ?? ''); setContent(selected?.latestVersion.content ?? blankContent());
    setDirty(false); setConfirmed(false); setRemoveConfirmed(false); setFailure(undefined); setMessage(undefined);
  };
  const patchBlock = (index: number, value: WebsiteNewsBlock) => {
    change({ ...content, blocks: content.blocks.map((block, position) => position === index ? value : block) });
  };
  const save = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!state || busy) return;
    const snapshot = content, articleSlug = slug;
    setBusy(true); setFailure(undefined); setMessage(undefined);
    saveWebsiteNewsDraft(client, state.siteId, articleSlug, article?.revision ?? null, snapshot)
      .then(saved => {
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
    setBusy(true); setFailure(undefined); setMessage(undefined);
    publishWebsiteNews(client, article)
      .then(published => {
        setState(current => current ? replaceArticle(current, published) : current);
        setConfirmed(false); setRemoveConfirmed(false); setMessage('News article published to the consumer website.');
      })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  const unpublish = () => {
    if (!state || !article?.publishedVersionId || dirty || !removeConfirmed || busy) return;
    setBusy(true); setFailure(undefined); setMessage(undefined);
    unpublishWebsiteNews(client, article)
      .then(unpublished => {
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

  return <details className="property-catalogue-admin property-website-pages property-website-news">
    <summary>Manage News articles</summary>
    {busy && !state ? <p role="status">Loading News articles…</p> : null}
    {failure ? <p className="property-error" role="alert">{failure}</p> : null}
    {state ? <form onSubmit={save}>
      <p>News is managed only here in DSH. Save an immutable private draft before publishing. Copy is plain text; links, HTML and Markdown are not accepted.</p>
      <label>Article
        <select value={selectedSlug} disabled={busy} onChange={event => { choose(event.target.value); }}>
          <option value="">New article</option>
          {state.articles.map(item => <option key={item.id} value={item.slug}>{item.latestVersion.content.title}</option>)}
        </select>
      </label>
      <label>URL slug
        <input required maxLength={80} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" value={slug} disabled={Boolean(article)}
          placeholder="local-market-update" onChange={event => { setSlug(event.target.value); setDirty(true); }} />
      </label>
      <label>Title
        <input required maxLength={160} value={content.title} onChange={event => { change({ ...content, title: event.target.value }); }} />
      </label>
      <label>Summary
        <textarea required maxLength={320} value={content.summary} onChange={event => { change({ ...content, summary: event.target.value }); }} />
      </label>
      <label>Original publication date
        <input required type="date" max={dateValue(todaySeconds())} value={dateValue(content.sourcePublishedAt)}
          onChange={event => { if (event.target.value) change({ ...content, sourcePublishedAt: dateSeconds(event.target.value) }); }} />
      </label>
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
      <button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save News draft'}</button>
      {article ? <WebsiteNewsPublicationControls article={article} busy={busy} dirty={dirty}
        publishConfirmed={confirmed} removeConfirmed={removeConfirmed}
        onPublishConfirmed={setConfirmed} onRemoveConfirmed={setRemoveConfirmed}
        onPublish={publish} onUnpublish={unpublish} /> : null}
      {state.nextCursor ? <button type="button" className="text-button" disabled={busy} onClick={loadMore}>Load more News articles</button> : null}
      {message ? <p className="property-catalogue-admin__receipt" role="status">{message}</p> : null}
    </form> : null}
  </details>;
}
