export interface TodoMessageChoice { readonly sequence: number; readonly label: string }
export interface TodoMessagePage { readonly messages: readonly TodoMessageChoice[]; readonly nextBefore: number | null }

export interface TodoMessageExcerpt { readonly speaker: string; readonly text: string }

/** Turn the bounded server label into a compact plain-text preview for the picker. */
export function todoMessageExcerpt(label: string): TodoMessageExcerpt {
  const match = label.match(/^\s*(You|User|Assistant)\s*:\s*/iu);
  const speaker = match?.[1]?.toLocaleLowerCase() === 'assistant' ? 'Assistant' : match ? 'You' : 'Message';
  const source = match ? label.slice(match[0].length) : label;
  const text = source
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/(?:\*\*|__|~~|`)/gu, '')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-+*])\s+/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return { speaker, text: text || 'No text in this message.' };
}

/** Fetch one bounded, owner-filtered history page without mutating native chat state. */
export async function todoMessagePage(sessionId: string, before: number | undefined, signal: AbortSignal): Promise<TodoMessagePage> {
  const query = new URLSearchParams({ sessionId, ...(before === undefined ? {} : { before: String(before) }) });
  const response = await fetch(`/office-todo/messages?${query.toString()}`, { credentials: 'same-origin', headers: { accept: 'application/json' }, signal });
  if (!response.ok) throw new Error('Messages are unavailable.');
  const result: unknown = await response.json();
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Messages are unavailable.');
  const page = result as { messages?: unknown; nextBefore?: unknown };
  if (!Array.isArray(page.messages) || page.messages.length > 20
    || !(page.nextBefore === null || (Number.isSafeInteger(page.nextBefore) && (page.nextBefore as number) >= 0 && (page.nextBefore as number) <= 50000))) throw new Error('Messages are unavailable.');
  if (before !== undefined && page.nextBefore !== null && (page.nextBefore as number) >= before) throw new Error('Messages are unavailable.');
  let previous = before ?? 50001;
  const messages = page.messages.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Messages are unavailable.');
    const value = item as { sequence?: unknown; label?: unknown };
    if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) < 0 || (value.sequence as number) >= previous
      || typeof value.label !== 'string' || !value.label || value.label.length > 151) throw new Error('Messages are unavailable.');
    previous = value.sequence as number;
    return { sequence: value.sequence as number, label: value.label };
  });
  return { messages, nextBefore: page.nextBefore as number | null };
}
