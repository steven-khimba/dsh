import { isLiveVoiceIdentity } from './live-voice-identity.js';
import type { WorkspaceStore } from './workspace-store.js';

export function normaliseNativeConversationTitle(value: string): string {
  const title = value.trim().replace(/[\uD800-\uDFFF]/gu, '\ufffd') || 'Untitled conversation';
  if (title.length <= 200) return title;
  const end = title.charCodeAt(198);
  return `${title.slice(0, end >= 0xd800 && end <= 0xdbff ? 198 : 199)}…`;
}

export function readNativeWorkSummary(store: WorkspaceStore, id: string) {
  if (!id || id.length > 256 || isLiveVoiceIdentity(id)) return undefined;
  const session = store.sessionSummary(id);
  if (!session || session.header.origin === 'subagent' || session.header.parentSession || session.header.blank === true) return undefined;
  const timestamp = session.header.createdAt;
  const createdAt = typeof timestamp === 'number' && Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : 0;
  return { id, title: normaliseNativeConversationTitle(session.title), createdAt,
    revision: session.revision, eventCount: session.eventCount };
}
