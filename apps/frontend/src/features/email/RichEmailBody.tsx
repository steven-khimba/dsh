import { createElement, useEffect, useState, type ReactNode } from 'react';
import type { EmailDraftPreview, EmailMailboxRichBody, EmailMessage, EmailRichBody, EmailRichNode, EmailUid } from '../../adapters/email-client.js';

function nodes(values: readonly EmailRichNode[], body: EmailRichBody, prefix = ''): ReactNode[] {
  return values.map((node, index) => {
    if (typeof node === 'string') return node;
    const key = `${prefix}${String(index)}`;
    if (node.tag === 'img') {
      const image = node.image === undefined ? undefined : body.images[node.image];
      return <span className="email-rich-image" role="img" aria-label={image?.alt || 'Email image not loaded'} key={key}>[{image?.alt || 'Image not loaded'}]</span>;
    }
    const props: Record<string, unknown> = { key };
    if (node.style !== undefined) props['style'] = node.style;
    if (node.href !== undefined) Object.assign(props, { href: node.href, target: '_blank', rel: 'noopener noreferrer' });
    if (node.span !== undefined && node.span > 1) props['colSpan'] = node.span;
    return createElement(node.tag, props, node.tag === 'br' || node.tag === 'hr' ? undefined : nodes(node.children ?? [], body, `${key}-`));
  });
}

export function EmailPreviewBody({ body }: { readonly body: EmailDraftPreview['body'] }) {
  if (!body.rich?.nodes.length) return body.html
    ? <div className="email-preview-body"><p>Formatted HTML source (safe text display)</p><pre className="email-body">{body.html}</pre><details><summary>View plain-text alternative</summary><pre className="email-body">{body.text || '(Empty body)'}</pre></details></div>
    : <pre className="email-body">{body.text || '(Empty body)'}</pre>;
  return <div className="email-preview-body">
    <div className="email-rich-body">{nodes(body.rich.nodes, body.rich)}</div>
    {body.rich.limited ? <p className="email-alert">Formatting was limited for safe display. Check the plain-text alternative.</p> : null}
    <details><summary>View plain-text alternative</summary><pre className="email-body">{body.text || '(Empty body)'}</pre></details>
  </div>;
}

interface LoadedImage { readonly url?: string; readonly error?: string }

export const mailboxImagesToLoad = (body: EmailMailboxRichBody, allowRemote: boolean) =>
  body.images.filter(image => image.kind === 'inline' || allowRemote);

function mailboxNodes(values: readonly EmailRichNode[], body: EmailMailboxRichBody, images: Readonly<Record<string, LoadedImage>>, prefix = ''): ReactNode[] {
  return values.map((node, index) => {
    if (typeof node === 'string') return node;
    const key = `${prefix}${String(index)}`;
    if (node.tag === 'img') {
      const image = node.image === undefined ? undefined : body.images[node.image];
      const loaded = image === undefined ? undefined : images[image.id];
      if (loaded?.url) return <img className="email-rich-image" key={key} src={loaded.url} alt={image?.alt || 'Email image'} />;
      return <span className="email-rich-image" role="img" aria-label={image?.alt || 'Email image not loaded'} key={key}>[{image?.alt || 'Image not loaded'}{loaded?.error ? ` · ${loaded.error}` : ''}]</span>;
    }
    const props: Record<string, unknown> = { key };
    if (node.style !== undefined) props['style'] = node.style;
    if (node.href !== undefined) Object.assign(props, { href: node.href, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' });
    if (node.span !== undefined && node.span > 1) props['colSpan'] = node.span;
    return createElement(node.tag, props, node.tag === 'br' || node.tag === 'hr' ? undefined : mailboxNodes(node.children ?? [], body, images, `${key}-`));
  });
}

export function EmailMessageBody(props: {
  readonly detail: EmailMessage;
  readonly account: string;
  readonly folder: string;
  readonly uid: EmailUid;
  readonly loadImage: (image: string, allowRemote: boolean, signal: AbortSignal) => Promise<Blob>;
}) {
  const rich = props.detail.rich;
  const loadImage = props.loadImage;
  const [plain, setPlain] = useState(!rich?.nodes.length);
  const [allowRemote, setAllowRemote] = useState(false);
  const [retry, setRetry] = useState(0);
  const [images, setImages] = useState<Readonly<Record<string, LoadedImage>>>({});
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (plain || !rich?.images.length) { setImages({}); setLoading(false); return; }
    const abort = new AbortController(), urls: string[] = [];
    let active = true;
    const queue = mailboxImagesToLoad(rich, allowRemote).slice();
    setImages({}); setLoading(queue.length > 0);
    const worker = async () => {
      while (!abort.signal.aborted) {
        const image = queue.shift();
        if (image === undefined) return;
        try {
          const blob = await loadImage(image.id, image.kind === 'remote', abort.signal);
          if (!active) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          setImages(value => ({ ...value, [image.id]: { url } }));
        } catch (reason) {
          if (active) setImages(value => ({ ...value, [image.id]: { error: reason instanceof Error ? reason.message : 'Image could not load.' } }));
        }
      }
    };
    Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker)).then(() => {
      if (active) setLoading(false);
    }).catch(() => undefined);
    return () => {
      active = false; abort.abort();
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [allowRemote, loadImage, plain, retry, rich]);

  if (!rich?.nodes.length) return <pre className="email-body">{props.detail.text || '(Empty body)'}</pre>;
  const remoteCount = rich.images.filter(image => image.kind === 'remote').length;
  const failed = Object.values(images).some(image => image.error !== undefined);
  return <div className="email-preview-body">
    <div className="email-actions"><button type="button" onClick={() => { setPlain(value => !value); }}>{plain ? 'View formatted message' : 'View plain text'}</button>{!plain && remoteCount > 0 ? <button type="button" disabled={allowRemote} onClick={() => { setAllowRemote(true); }}>{allowRemote ? 'External images allowed for this message' : `Load external images (${String(remoteCount)})`}</button> : null}{!plain && failed ? <button type="button" onClick={() => { setRetry(value => value + 1); }}>Retry images</button> : null}</div>
    {!plain && remoteCount > 0 && !allowRemote ? <p className="email-alert">External images are blocked by default. Loading may reveal your reading time and network address to the sender. Consent applies only to this message.</p> : null}
    {loading ? <p role="status">Loading message images…</p> : null}
    {plain ? <pre className="email-body">{props.detail.text || '(Empty body)'}</pre> : <div className="email-rich-body">{mailboxNodes(rich.nodes, rich, images)}</div>}
    {props.detail.truncated || rich.limited ? <p className="email-alert">Body or formatting exceeds the display limit. Some content was omitted; try plain text or your mail client.</p> : null}
  </div>;
}
