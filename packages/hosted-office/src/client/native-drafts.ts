import { observeDomMutations } from './frame-coalescer.js';
import {
  createDraftController, purgeExpiredLocalDrafts,
  type DraftController, type DraftIdentity, type DraftRequestOptions, type DraftSnapshot, type DraftStatus,
} from '../../../../apps/frontend/src/adapters/private-drafts.js';
import { createOfficeClient } from '../../../../apps/frontend/src/adapters/office-client.js';
import type { DocumentPreviewChat } from '../../../../apps/frontend/src/shared/document-preview.js';
import type { LaunchContext, SnapshotStore } from './launch-intent.js';

export type DraftIdentitySource = () => DraftIdentity | null;
export { clearLocalDrafts, clearNativeComposerDrafts } from '../../../../apps/frontend/src/adapters/private-drafts.js';
export { createDraftController };
export type { DraftController, DraftIdentity, DraftStatus, DraftSnapshot };

interface NativeDraftResponse { error?: string; code?: string; current?: unknown }

export async function nativeDraftRequest(path: string, options: DraftRequestOptions) {
  const { organisationId, ...requestOptions } = options;
  const client = createOfficeClient({ ...(organisationId ? { organisationId } : {}), validateOrganisationResponse: false });
  try { return await client.request<NativeDraftResponse>(path, requestOptions); }
  finally { client.dispose(); }
}

const copy: Record<DraftStatus['state'], string> = {
  editing: 'Saving private draft…',
  local: 'Saved on this device · Waiting to sync',
  saved: 'Private draft saved',
  unavailable: 'Private draft could not sync',
  conflict: 'Private draft changed on another device',
  deleted: 'This conversation was deleted',
  empty: '',
};

export function showNativeDraftStatus(element: HTMLElement, status: DraftStatus) {
  element.textContent = copy[status.state];
  element.hidden = status.state === 'empty';
}

export function createDraftAction(label: string, action: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.onclick = action;
  return button;
}

interface NativeInputState {
  draft: string;
  phase: string;
  attachmentIds: readonly string[];
}

interface NativeInput {
  state: SnapshotStore<NativeInputState>;
  setDraft(text: string): void;
  insertQuote(text: string, summary: { label: string; title: string; detail: string; body: string }): boolean;
  focus(): void;
}

function composerFor(context: LaunchContext, sessionId: string): NativeInput | null {
  const binding = context.sessions.binding(sessionId) as { ctx?: unknown } | undefined;
  const resolver = context.conversation.input as unknown as { for?(scope: unknown): NativeInput };
  if (!binding?.ctx || typeof resolver.for !== 'function') return null;
  try { return resolver.for(binding.ctx); }
  catch { return null; } // Navigation may remove the retained binding before the next render.
}

/** Capture the visible chat at preview open so a later navigation cannot redirect its quotes. */
export function captureDocumentPreviewChat(context: LaunchContext, chatIsActive: () => boolean): DocumentPreviewChat | undefined {
  const activeChat = () => {
    if (!chatIsActive()) return undefined;
    const [chat, other] = Array.from(document.querySelectorAll<HTMLElement>('[data-conversation-session]'))
      .filter(candidate => candidate.querySelector('[data-composer-input]')?.getClientRects().length);
    return other ? undefined : chat;
  };
  const chat = activeChat();
  const sessionId = chat?.dataset.conversationSession;
  if (!sessionId) return undefined;
  const input = composerFor(context, sessionId);
  if (!input || typeof input.insertQuote !== 'function') return undefined;
  const stillCurrent = () => activeChat() === chat && chat.dataset.conversationSession === sessionId
    && composerFor(context, sessionId) === input;
  return {
    addExcerpt({ filename, page, text }) {
      const title = filename.replace(/\s+/gu, ' ').trim();
      const detail = `Page ${String(page)}`;
      return stillCurrent() && input.insertQuote(`${title} · ${detail}\n\n${text}`, {
        label: 'Document excerpt', title, detail, body: text,
      });
    },
    focus() { if (stillCurrent()) input.focus(); },
  };
}

/** Uses the native input's acknowledgement and editor state without simulating a send. */
export function installNativeDraftRecovery(
  context: LaunchContext,
  identitySource: DraftIdentitySource,
  subscribeIdentity?: (listener: () => void) => () => void,
): () => void {
  let activeKey: string | null = null;
  let activeSeat: Element | undefined;
  let close: (() => void) | undefined;
  let frame = 0;
  let started = false;
  const refresh = () => {
    const identity = identitySource();
    const composer = document.querySelector<HTMLElement>('[data-conversation-session]');
    const id = composer?.dataset.conversationSession;
    const seat = composer?.querySelector('[data-composer-seat]');
    const key = identity && id && seat ? JSON.stringify([identity.userId, identity.organisationId, id]) : null;
    if (key === activeKey && seat === activeSeat) return;
    close?.();
    close = undefined;
    activeKey = null;
    activeSeat = undefined;
    if (!identity || !id || !seat || !key) return;
    const input = composerFor(context, id);
    if (!input) return;
    activeKey = key;
    activeSeat = seat;
    if (!started) {
      started = true;
      purgeExpiredLocalDrafts().catch(() => {});
    }
    const notice = document.createElement('small');
    notice.setAttribute('role', 'status');
    notice.hidden = true;
    notice.dataset.officeDraftStatus = '';
    seat.append(notice);
    let active = true;
    let ready = false;
    let previous = input.state.getSnapshot();
    let lastText = previous.draft;
    let submitted = false;
    let editedDuringRestore = false;
    let shownConflictKey: string | undefined;
    const controller = createDraftController({
      request: nativeDraftRequest, endpoint: '/office-drafts', identity, id: `chat:${id}`, resourceId: id, kind: 'chat',
      onStatus(status) {
        if (!active) return;
        // Repeated conflict emissions for the same server draft must not
        // re-append a duplicate comparison; only a new conflict identity does.
        if (status.state === 'conflict') {
          let conflictKey: string;
          try { conflictKey = JSON.stringify(status.current ?? null); }
          catch { conflictKey = String(status.current); }
          if (conflictKey === shownConflictKey) return;
          shownConflictKey = conflictKey;
        } else {
          shownConflictKey = undefined;
        }
        showNativeDraftStatus(notice, status);
        if (status.state === 'deleted') {
          const currentIdentity = identitySource();
          if (activeKey === key && currentIdentity?.userId === identity.userId
            && currentIdentity.organisationId === identity.organisationId
            && document.querySelector('[data-conversation-session]') === composer
            && composer.dataset.conversationSession === id && composer.querySelector('[data-composer-seat]') === seat
            && input.state.getSnapshot().phase === 'plain') {
            input.setDraft('');
          }
          return;
        }
        if (status.state !== 'conflict') return;
        const otherText = status.current?.data.text;
        const detail = document.createElement('details');
        const heading = document.createElement('summary');
        heading.textContent = 'Compare private drafts';
        const other = document.createElement('p');
        other.textContent = typeof otherText === 'string' ? otherText : 'The draft was removed on the other device.';
        const keep = createDraftAction('Keep this chat draft', () => {
          controller.resolveConflict(status.current, { text: input.state.getSnapshot().draft });
        });
        detail.append(heading, other, keep);
        if (typeof otherText === 'string') {
          const use = createDraftAction('Use the other draft', () => {
            const snapshot = input.state.getSnapshot();
            if (snapshot.phase !== 'plain' || snapshot.attachmentIds.length > 0) return;
            input.setDraft(otherText);
            controller.resolveConflict(status.current, { text: otherText });
          });
          detail.append(use);
        }
        notice.append(detail);
      },
    });
    const unsubscribe = input.state.subscribe(() => {
      const snapshot = input.state.getSnapshot();
      if (snapshot.phase === 'sending') submitted = true;
      if (snapshot.draft !== lastText) {
        if (!ready) editedDuringRestore = true;
        const accepted = submitted && previous.phase === 'sending' && snapshot.phase !== 'sending' && !snapshot.draft;
        lastText = snapshot.draft;
        if (accepted) {
          submitted = false;
          controller.committed(controller.snapshot()).catch(() => {});
        } else if (ready || snapshot.draft) controller.change({ text: snapshot.draft });
      }
      if (submitted && snapshot.phase === 'plain' && snapshot.draft) submitted = false;
      previous = snapshot;
    });
    controller.restore().then(draft => {
      if (!active) return;
      ready = true;
      if (editedDuringRestore) return;
      const text = draft?.data.text;
      const snapshot = input.state.getSnapshot();
      if (typeof text === 'string' && text && !snapshot.draft && snapshot.phase === 'plain' && snapshot.attachmentIds.length === 0) {
        input.setDraft(text);
      } else if (typeof text === 'string' && text !== snapshot.draft) {
        const compare = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'A private draft is available';
        const prior = document.createElement('p');
        prior.textContent = text;
        const restore = createDraftAction('Restore saved draft', () => {
          const current = input.state.getSnapshot();
          if (current.phase !== 'plain' || current.attachmentIds.length > 0) return;
          input.setDraft(text);
          compare.remove();
        });
        compare.append(summary, prior, restore);
        notice.hidden = false;
        notice.append(compare);
      } else if (draft === null && snapshot.draft) controller.change({ text: snapshot.draft });
    }).catch(() => {});
    close = () => {
      active = false;
      unsubscribe();
      notice.remove();
      controller.flush().finally(() => controller.dispose()).catch(() => {});
    };
  };
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(refresh);
  };
  const disconnectObserver = observeDomMutations(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-conversation-session'] }, schedule);
  const unsubscribeIdentity = subscribeIdentity?.(schedule);
  const unsubscribeSessions = context.sessions.list.subscribe(schedule);
  schedule();
  return () => {
    disconnectObserver();
    unsubscribeIdentity?.();
    unsubscribeSessions();
    cancelAnimationFrame(frame);
    close?.();
  };
}
