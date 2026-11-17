/** Find the last successful native prepare call in a session event snapshot. */
export function latestTodoPrepareAction(snapshot: unknown): { taskId: string; sequence: number } | undefined {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray((snapshot as { entries?: unknown }).entries)) return undefined;
  const calls = new Map<string, string>();
  let result: { taskId: string; sequence: number } | undefined;
  for (const item of (snapshot as { entries: unknown[] }).entries) {
    if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'event') continue;
    const event = (item as { event?: unknown }).event;
    if (!event || typeof event !== 'object') continue;
    const value = event as { type?: unknown; seq?: unknown; data?: unknown };
    if (!value.data || typeof value.data !== 'object') continue;
    const data = value.data as { name?: unknown; callId?: unknown; subCallId?: unknown; rootCallId?: unknown; arguments?: unknown; isError?: unknown; error?: unknown; message?: { source?: { callId?: unknown }; isError?: unknown } };
    if (value.type === 'tool/call' && data.name === 'todo_prepare_conversation' && typeof data.callId === 'string' && typeof data.arguments === 'string') {
      try {
        const args = JSON.parse(data.arguments) as { task_id?: unknown };
        if (typeof args.task_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(args.task_id)) calls.set(data.callId, args.task_id);
      } catch { /* Ignore incomplete or malformed tool calls. */ }
    }
    if (value.type === 'tool/result' && data.error === undefined && data.message?.isError !== true && typeof data.message?.source?.callId === 'string' && Number.isSafeInteger(value.seq)) {
      const id = calls.get(data.message.source.callId);
      if (id && (!result || (value.seq as number) > result.sequence)) result = { taskId: id, sequence: value.seq as number };
    }
    // PTC completion contains the original validated argument object and can
    // be displayed even if its earlier start event has left the event window.
    if (value.type === 'tool/ptc-dispatch' && data.name === 'todo_prepare_conversation' && data.isError === false
      && typeof data.subCallId === 'string' && data.subCallId.length > 0 && typeof data.rootCallId === 'string' && data.rootCallId.length > 0
      && data.arguments && typeof data.arguments === 'object' && !Array.isArray(data.arguments) && Number.isSafeInteger(value.seq) && (value.seq as number) >= 0) {
      const id = (data.arguments as { task_id?: unknown }).task_id;
      if (typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)
        && (!result || (value.seq as number) > result.sequence)) result = { taskId: id, sequence: value.seq as number };
    }
  }
  return result;
}
