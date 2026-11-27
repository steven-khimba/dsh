import { z } from 'zod';
import type { Handler } from 'hono';
import { privateWorkspace } from './db.js';
import { projectNativeTimeline, type NativeTimelineItem } from './native-workspace-history.js';
import { nativeError } from './native-errors.js';
import { readNativeWorkspaceAccess } from './native-prompt.js';
import type { PropertyResultReference } from './workspace-store.js';
import type { AppBindings, Env, WorkspaceRecord } from './types.js';

const maximumMuxFrameCharacters = 4 * 1024 * 1024;
const maximumQueuedSseBytes = 3 * 1024 * 1024;
const maximumAssistantCharacters = 128_000;
const maximumAssistantDeltaCharacters = 8_192;
const reauthoriseIntervalMilliseconds = 2_000;
const heartbeatIntervalMilliseconds = 15_000;
const encoder = new TextEncoder();

export async function readNativeStreamWorkspace(
  env: Env, storage: Pick<DurableObjectStorage, 'get'>, sessionHash: string, accessHash: string,
): Promise<WorkspaceRecord | null> {
  const keys = ['workspaceId', 'deleted', 'deletionPending'];
  const state = await storage.get(keys);
  const id = state.get('workspaceId');
  if (typeof id !== 'string' || state.get('deleted') || state.get('deletionPending')) return null;
  const workspace = await readNativeWorkspaceAccess(env, id, sessionHash, accessHash);
  if (!workspace) return null;
  // Recheck the local lifecycle fence after the D1 read, which can overlap deletion.
  const current = await storage.get(keys);
  return current.get('workspaceId') === id && !current.get('deleted') && !current.get('deletionPending')
    ? workspace : null;
}

const eventRecord = z.object({ type: z.literal('event'), event: z.unknown() }).loose();
const assistantAttempt = z.object({
  attemptId: z.string().min(1).max(256),
  startedAfterSeq: z.number().int().min(-1),
  turn: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  nextIndex: z.number().int().nonnegative().max(100_000),
  stream: z.array(z.unknown()).max(4_096),
}).strict();
const followSnapshot = z.object({
  type: z.literal('snapshot'),
  header: z.object({ id: z.string().min(1).max(256), origin: z.string().max(64).optional() }).loose(),
  cursor: z.number().int().min(-1).max(50_000),
  records: z.array(eventRecord).max(4_000),
  hasMore: z.boolean(),
  assistantStream: z.object({
    revision: z.number().int().nonnegative(),
    activeAttempt: assistantAttempt.optional(),
  }).strict().optional(),
}).loose();

type NativeStreamFrame =
  | {
    type: 'snapshot'; epoch: string; revision: number; conversationId: string;
    cursor: number; hasMore: boolean; nextBefore: number | null; items: NativeTimelineItem[];
    assistant: NativeAssistantBaseline | null; activeTurn?: ActiveTurn | null;
  }
  | {
    type: 'durable'; epoch: string; revision: number; cursor: number;
    operation: 'append' | 'replace'; replace?: { startSequence: number; endSequence: number };
    items: NativeTimelineItem[]; activeTurn?: ActiveTurn | null;
  }
  | {
    type: 'assistant'; epoch: string; revision: number; phase: 'start';
    attemptId: string; startedAfterSequence: number;
  }
  | {
    type: 'assistant'; epoch: string; revision: number; phase: 'delta';
    attemptId: string; text: string; truncated: boolean;
  }
  | {
    type: 'assistant'; epoch: string; revision: number; phase: 'end';
    attemptId: string; outcome: 'committed' | 'abandoned'; sequence: number | null;
  };

type NativeStreamFrameInput<T = NativeStreamFrame> = T extends NativeStreamFrame
  ? Omit<T, 'epoch' | 'revision'> : never;

interface NativeAssistantBaseline {
  attemptId: string;
  startedAfterSequence: number;
  text: string;
  textTruncated: boolean;
}

interface ActiveTurn {
  sequence: number;
  startedAt: number;
}

interface StreamState {
  readonly epoch: string;
  publicationRevision: number;
  cursor: number;
  opened: boolean;
  assistant?: { attemptId: string; streamRevision: number; nextIndex: number; characters: number; truncated: boolean };
}

interface NativeConversationStreamOptions {
  conversationId: string;
  accessExpiresAt: number;
  authorised: () => Promise<boolean>;
  resultReferences: () => readonly PropertyResultReference[];
  replacedSequences?: (sequences: readonly number[]) => ReadonlySet<number>;
  controls?: boolean;
  readEvent?: (sequence: number) => unknown;
  onClose?: (close: () => void) => void;
  onClosed?: (close: () => void) => void;
  reauthoriseEveryMs?: number;
  heartbeatEveryMs?: number;
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord : undefined;
}

function safeInteger(value: unknown, minimum = 0): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= minimum ? value as number : undefined;
}

function turnIdentity(event: unknown): ActiveTurn | null {
  const value = record(event);
  const sequence = safeInteger(value?.seq);
  const startedAt = safeInteger(value?.time);
  return value?.type === 'turn/start' && sequence !== undefined && sequence < 50_000 && startedAt !== undefined
    ? { sequence, startedAt } : null;
}

function snapshotTurn(
  projection: unknown, events: readonly unknown[], cursor: number, readEvent?: (sequence: number) => unknown,
): ActiveTurn | null {
  const baseline = record(projection);
  const open = record(record(baseline?.values)?.turnBoundary)?.openTurnStartSeq;
  if (baseline?.asOfSeq === cursor) {
    if (open === null) return null;
    const sequence = safeInteger(open);
    if (sequence !== undefined && sequence <= cursor) {
      const event = events.find(event => record(event)?.seq === sequence) ?? readEvent?.(sequence);
      const turn = turnIdentity(event);
      return turn?.sequence === sequence ? turn : null;
    }
  }
  return turnIdentity(events.findLast(event => {
    const type = record(event)?.type;
    return type === 'turn/start' || type === 'turn/end';
  }));
}

function assistantBaseline(value: z.infer<typeof assistantAttempt> | undefined): NativeAssistantBaseline | null {
  if (!value) return null;
  let members = 0;
  let text = '';
  let truncated = false;
  const append = (fragment: string) => {
    const remaining = maximumAssistantCharacters - text.length;
    if (fragment.length > remaining) truncated = true;
    if (remaining > 0) text += fragment.slice(0, remaining);
  };
  for (const raw of value.stream) {
    const item = record(raw);
    if (!item || members >= value.nextIndex) break;
    if ((item.type === 'text-chunks' || item.type === 'reasoning-chunks') && Array.isArray(item.texts)) {
      for (const fragment of item.texts) {
        if (members++ >= value.nextIndex) break;
        if (item.type === 'text-chunks' && typeof fragment === 'string') append(fragment);
      }
      continue;
    }
    if (item.type === 'tool-call-chunks' && Array.isArray(item.args)) {
      members += Math.min(item.args.length, value.nextIndex - members);
      continue;
    }
    if (item.type === 'chunk') {
      members += 1;
      const chunk = record(item.chunk);
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') append(chunk.text);
    }
  }
  return {
    attemptId: value.attemptId, startedAfterSequence: value.startedAfterSeq,
    text, textTruncated: truncated,
  };
}

function replacement(event: UnknownRecord): { startSequence: number; endSequence: number } | undefined {
  const surface = record(event.surfaceOp);
  const seq = safeInteger(event.seq);
  const start = safeInteger(surface?.startSeq);
  const end = safeInteger(surface?.endSeq);
  return surface?.op === 'replace' && seq !== undefined && start !== undefined && end !== undefined
    && start <= end && end < seq ? { startSequence: start, endSequence: end } : undefined;
}

function projectDurable(
  event: unknown,
  references: readonly PropertyResultReference[],
): Pick<Extract<NativeStreamFrame, { type: 'durable' }>, 'operation' | 'replace' | 'items'> | undefined {
  const value = record(event);
  if (!value) return undefined;
  const replace = replacement(value);
  const append = value.surfaceOp === 'append' || value.type === 'deliverables/presented';
  if (!append && !replace) return undefined;
  const projected = projectNativeTimeline([{ ...value, surfaceOp: 'append' }], references);
  if (!projected.length) {
    if (!replace) return undefined;
    return { operation: 'replace', replace, items: [{
      kind: 'unsupported', sequence: safeInteger(value.seq)!, time: safeInteger(value.time) ?? null, reason: 'rich-content',
    }] };
  }
  return replace
    ? { operation: 'replace', replace, items: projected.map(item => item.kind === 'message' ? { ...item, captureUnavailable: true } : item) }
    : { operation: 'append', items: projected };
}

function followOpen(conversationId: string, streamId: string): string {
  return JSON.stringify({
    type: 'open', streamId, endpoint: 'session/follow',
    payload: { args: { request: {
      address: { kind: 'session', sessionId: conversationId },
      activate: false,
      assistantStream: true,
      maxMessages: 50,
      turnWindow: { minMessages: 20, minTurns: 3 },
    } } },
  });
}

function sse(frame: NativeStreamFrame): Uint8Array {
  return encoder.encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
}

/**
 * Translate one trusted Harness follow generation into the bounded native SSE
 * contract. No raw Remote, event, prompt, Tool or reasoning payload is copied.
 */
export function nativeConversationSse(socket: WebSocket, options: NativeConversationStreamOptions): Response {
  const accessExpiryMilliseconds = options.accessExpiresAt * 1_000;
  if (!Number.isSafeInteger(options.accessExpiresAt) || accessExpiryMilliseconds <= Date.now()) {
    try { socket.close(1008, 'Native access expired'); } catch { /* Socket is already closed. */ }
    return nativeError(401, 'Sign in to continue');
  }
  const streamId = crypto.randomUUID();
  const state: StreamState = { epoch: crypto.randomUUID(), publicationRevision: 0, cursor: -1, opened: false };
  const queue: Uint8Array[] = [];
  let queuedBytes = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let ended = false;
  let draining = false;
  let pendingMuxCharacters = 0;
  let pendingMuxFrames = 0;
  const timers: {
    reauthorise?: ReturnType<typeof setTimeout>;
    heartbeat?: ReturnType<typeof setInterval>;
    expiry?: ReturnType<typeof setTimeout>;
  } = {};

  const flush = () => {
    if (!controller || ended) return;
    while (queue.length && (controller.desiredSize ?? 0) > 0) {
      const chunk = queue.shift()!;
      queuedBytes -= chunk.byteLength;
      controller.enqueue(chunk);
    }
    if (draining && !queue.length) {
      ended = true;
      try { controller.close(); } catch { /* Consumer already cancelled. */ }
    }
  };
  const cancelUpstream = () => {
    if (socket.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify({ type: 'cancel', streamId })); } catch { /* Socket is already failing. */ }
      try { socket.close(1000, 'Native follow ended'); } catch { /* Socket is already closed. */ }
    }
  };
  const finish = (discard = false) => {
    if (ended || draining) return;
    if (timers.reauthorise) clearTimeout(timers.reauthorise);
    if (timers.heartbeat) clearInterval(timers.heartbeat);
    if (timers.expiry) clearTimeout(timers.expiry);
    cancelUpstream();
    options.onClosed?.(finish);
    if (discard) { queue.length = 0; queuedBytes = 0; }
    draining = true;
    flush();
  };
  const fail = () => finish(true);
  const queueChunk = (item: Uint8Array) => {
    if (ended || draining) return;
    if (item.byteLength > maximumQueuedSseBytes || queuedBytes + item.byteLength > maximumQueuedSseBytes) {
      fail(); return;
    }
    queue.push(item); queuedBytes += item.byteLength; flush();
  };
  const publish = (frame: NativeStreamFrameInput) => {
    if (ended || draining) return;
    const item = sse({ ...frame, epoch: state.epoch, revision: ++state.publicationRevision } as NativeStreamFrame);
    queueChunk(item);
  };

  const reauthoriseEveryMs = Math.max(250, Math.min(
    options.reauthoriseEveryMs ?? reauthoriseIntervalMilliseconds,
    reauthoriseIntervalMilliseconds,
  ));
  let lastAuthorisedAt = 0;
  let authorityCheck: Promise<boolean> | undefined;
  const authorityActive = (force = false): Promise<boolean> => {
    const checkedAt = Date.now();
    if (!force && lastAuthorisedAt > 0 && checkedAt - lastAuthorisedAt < reauthoriseEveryMs) {
      return Promise.resolve(true);
    }
    if (authorityCheck) return authorityCheck;
    authorityCheck = options.authorised().then(active => {
      if (active) lastAuthorisedAt = Date.now();
      return active;
    }).finally(() => { authorityCheck = undefined; });
    return authorityCheck;
  };

  const handleSnapshot = (raw: unknown): boolean => {
    const parsed = followSnapshot.safeParse(raw);
    if (!parsed.success || parsed.data.header.id !== options.conversationId || parsed.data.header.origin === 'subagent') return false;
    const events = parsed.data.records.map(item => item.event);
    const sequences = events.map(event => safeInteger(record(event)?.seq));
    const oldest = sequences[0];
    if ((parsed.data.hasMore && (oldest === undefined || oldest <= 0))
      || sequences.some(seq => seq === undefined)
      || sequences.some((seq, index) => index > 0 && seq! <= sequences[index - 1]!)
      || (sequences.length === 0 ? parsed.data.cursor !== -1 : sequences.at(-1) !== parsed.data.cursor)) return false;
    const assistant = assistantBaseline(parsed.data.assistantStream?.activeAttempt);
    if (assistant && assistant.startedAfterSequence > parsed.data.cursor) return false;
    state.cursor = parsed.data.cursor;
    state.opened = true;
    if (assistant) {
      const active = parsed.data.assistantStream!.activeAttempt!;
      state.assistant = {
        attemptId: assistant.attemptId, streamRevision: parsed.data.assistantStream!.revision, nextIndex: active.nextIndex,
        characters: assistant.text.length, truncated: assistant.textTruncated,
      };
    }
    publish({
      type: 'snapshot', conversationId: options.conversationId, cursor: parsed.data.cursor,
      hasMore: parsed.data.hasMore, nextBefore: parsed.data.hasMore ? oldest ?? null : null,
      items: projectNativeTimeline(events, options.resultReferences(), options.replacedSequences), assistant,
      ...(options.controls ? { activeTurn: snapshotTurn(parsed.data.projections, events, state.cursor, options.readEvent) } : {}),
    });
    return true;
  };

  const handleAssistant = (raw: unknown): boolean => {
    const value = record(raw);
    const frame = record(value?.frame);
    if (value?.type !== 'assistant-stream' || !frame) return false;
    const attemptId = typeof frame.attemptId === 'string' && frame.attemptId.length > 0 && frame.attemptId.length <= 256
      ? frame.attemptId : undefined;
    const streamRevision = safeInteger(frame.revision);
    if (!attemptId || streamRevision === undefined) return false;
    if (frame.type === 'start') {
      const startedAfter = safeInteger(frame.startedAfterSeq, -1);
      if (startedAfter === undefined || startedAfter > state.cursor) return false;
      state.assistant = { attemptId, streamRevision, nextIndex: 0, characters: 0, truncated: false };
      publish({ type: 'assistant', phase: 'start', attemptId, startedAfterSequence: startedAfter });
      return true;
    }
    const active = state.assistant;
    const index = safeInteger(frame.index);
    if (!active || active.attemptId !== attemptId || active.streamRevision !== streamRevision
      || index === undefined || index !== active.nextIndex) return false;
    if (frame.type === 'chunk') {
      active.nextIndex += 1;
      const chunk = record(frame.chunk);
      if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string' || !chunk.text) return true;
      const remaining = Math.max(0, maximumAssistantCharacters - active.characters);
      const text = chunk.text.slice(0, Math.min(remaining, maximumAssistantDeltaCharacters));
      const truncated = text.length !== chunk.text.length;
      active.characters += text.length;
      if (!text && active.truncated) return true;
      active.truncated ||= truncated;
      publish({ type: 'assistant', phase: 'delta', attemptId, text, truncated: active.truncated });
      return true;
    }
    if (frame.type === 'end') {
      const outcome = record(frame.outcome);
      const committed = outcome?.kind === 'committed';
      const sequence = committed ? safeInteger(outcome.seq) : undefined;
      if (outcome?.kind !== 'abandoned' && (!committed || sequence === undefined || sequence > state.cursor)) return false;
      state.assistant = undefined;
      publish({
        type: 'assistant', phase: 'end', attemptId,
        outcome: committed ? 'committed' : 'abandoned', sequence: committed ? sequence! : null,
      });
      return true;
    }
    return false;
  };

  const handleItem = (value: unknown): boolean => {
    if (!state.opened) return handleSnapshot(value);
    const entry = eventRecord.safeParse(value);
    if (entry.success) {
      const event = record(entry.data.event);
      const seq = safeInteger(event?.seq);
      if (seq === undefined || seq !== state.cursor + 1) return false;
      state.cursor = seq;
      const durable = projectDurable(entry.data.event, options.resultReferences());
      const boundary = options.controls && (event?.type === 'turn/start' || event?.type === 'turn/end');
      if (durable || boundary) publish({
        type: 'durable', cursor: seq, ...(durable ?? { operation: 'append', items: [] }),
        ...(boundary ? { activeTurn: turnIdentity(event) } : {}),
      });
      return true;
    }
    return handleAssistant(value);
  };

  let messages = Promise.resolve();
  socket.accept();
  try { socket.send(followOpen(options.conversationId, streamId)); }
  catch { socket.close(1011, 'Native follow could not start'); return nativeError(503, 'Conversation updates are unavailable'); }

  socket.addEventListener('message', event => {
    if (ended || draining || typeof event.data !== 'string' || event.data.length > maximumMuxFrameCharacters) {
      fail(); return;
    }
    const text = event.data;
    pendingMuxCharacters += text.length;
    pendingMuxFrames += 1;
    if (pendingMuxCharacters > maximumMuxFrameCharacters || pendingMuxFrames > 512) { fail(); return; }
    messages = messages.then(async () => {
      if (ended || draining || !await authorityActive(!state.opened)) { fail(); return; }
      let frame: UnknownRecord | undefined;
      try { frame = record(JSON.parse(text) as unknown); } catch { frame = undefined; }
      if (!frame || frame.streamId !== streamId) { fail(); return; }
      if (frame.type === 'item') {
        if (!handleItem(frame.value)) fail();
        return;
      }
      if (frame.type === 'end' || frame.type === 'error') { finish(frame.type === 'error'); return; }
      fail();
    }).catch(fail).finally(() => {
      pendingMuxCharacters -= text.length;
      pendingMuxFrames -= 1;
    });
  });
  socket.addEventListener('close', () => finish());
  socket.addEventListener('error', fail);
  const scheduleReauthorisation = () => {
    if (ended || draining) return;
    const delay = lastAuthorisedAt > 0
      ? Math.max(1, lastAuthorisedAt + reauthoriseEveryMs - Date.now())
      : reauthoriseEveryMs;
    timers.reauthorise = setTimeout(() => {
      void authorityActive().then(active => {
        if (!active) fail();
        else scheduleReauthorisation();
      }).catch(fail);
    }, delay);
  };
  scheduleReauthorisation();
  timers.heartbeat = setInterval(() => {
    if (state.opened) queueChunk(encoder.encode(': keepalive\n\n'));
  }, Math.max(250, options.heartbeatEveryMs ?? heartbeatIntervalMilliseconds));
  timers.expiry = setTimeout(fail, Math.min(2_147_483_647, Math.max(0, accessExpiryMilliseconds - Date.now())));

  const stream = new ReadableStream<Uint8Array>({
    start(value) { controller = value; flush(); },
    pull() { flush(); },
    cancel() { fail(); },
  });
  options.onClose?.(finish);
  return new Response(stream, { headers: {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-accel-buffering': 'no',
    connection: 'keep-alive',
  } });
}

export const nativeFollowOpenForTest = followOpen;

/** Open the owner stream using only the already validated native principal. */
const streamQuery = z.strictObject({
  controls: z.literal('1').optional(),
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
});

export const streamNativeConversation: Handler<AppBindings> = async c => {
  const parameters = new URL(c.req.url).searchParams;
  const query = streamQuery.safeParse(Object.fromEntries(parameters));
  if (!query.success || parameters.size !== Object.keys(query.data).length) return nativeError(400, 'Invalid conversation stream query');
  const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u).safeParse(c.req.param('conversationId'));
  if (!id.success) return nativeError(400, 'Invalid conversation stream request');
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  const workspace = await privateWorkspace(c.env, principal);
  if (query.data.expectedWorkspaceId && workspace.id !== query.data.expectedWorkspaceId) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.nativeConversationStream(
    id.data, principal.sessionHash, principal.accessHash, principal.accessExpiresAt,
    ...(query.data.controls ? [true] as const : []),
  );
};
