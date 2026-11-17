export interface TodoMessageChoice { readonly sequence: number; readonly label: string }

/** Extract only native user/assistant messages, never arbitrary tool results. */
export function todoMessageChoices(snapshot: unknown): TodoMessageChoice[] {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray((snapshot as { entries?: unknown }).entries)) return [];
  const choices: TodoMessageChoice[] = [];
  for (const entry of (snapshot as { entries: unknown[] }).entries) {
    if (!entry || typeof entry !== 'object' || (entry as { type?: unknown }).type !== 'event') continue;
    const event = (entry as { event?: unknown }).event;
    if (!event || typeof event !== 'object') continue;
    const value = event as { type?: unknown; seq?: unknown; data?: unknown };
    if ((value.type !== 'user/message' && value.type !== 'assistant/message') || !Number.isSafeInteger(value.seq) || (value.seq as number) < 0 || !value.data || typeof value.data !== 'object') continue;
    const data = value.data as { content?: unknown; message?: { content?: unknown } };
    const blocks = Array.isArray(data.content) ? data.content : Array.isArray(data.message?.content) ? data.message.content : [];
    const text = blocks.flatMap(block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string' ? [(block as { text: string }).text] : []).join(' ').replace(/\s+/gu, ' ').trim();
    if (text) choices.push({ sequence: value.seq as number, label: `${value.type === 'user/message' ? 'You' : 'Assistant'}: ${text.slice(0, 140)}` });
  }
  return choices.slice(-50).reverse();
}
