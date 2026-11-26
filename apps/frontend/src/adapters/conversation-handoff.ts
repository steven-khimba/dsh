export interface ConversationHandoff {
  readonly organisationId: string;
  readonly sessionId: string;
}

function decodeSegment(value: string, maximumLength: number): string | undefined {
  try {
    const standard = value.replaceAll('-', '+').replaceAll('_', '/');
    const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, '=');
    const bytes = Uint8Array.from(atob(padded), character => character.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return decoded && decoded.length <= maximumLength ? decoded : undefined;
  } catch { return undefined; }
}

export function parseConversationHandoff(value: string): ConversationHandoff | undefined {
  const route = value.replace(/^#\/?/u, '');
  const match = /^work\/conversation\/([A-Za-z0-9_-]{1,400})\/([A-Za-z0-9_-]{1,800})$/u.exec(route);
  if (!match) return undefined;
  const organisationId = match[1] ? decodeSegment(match[1], 100) : undefined;
  const sessionId = match[2] ? decodeSegment(match[2], 200) : undefined;
  return organisationId && sessionId ? { organisationId, sessionId } : undefined;
}
