import { liveVoiceWorkflows } from '@dsh-office/hosted-office/live-voice-workflows';

const MAX_PROVIDER_EVENT_CHARS = 1024 * 1024;
const MAX_AUDIO_DELTA_BYTES = 512 * 1024;
const MAX_PROVIDER_ID_CHARS = 256;
const MAX_TOOL_ARGUMENT_CHARS = 16 * 1024;
const MAX_RESPONSE_ITEMS = 8;

export const REALTIME_VOICE_URL = 'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini';

export const NAVIGATION_VOICE_TOOL = {
  type: 'function',
  name: 'open_reagent_workflow',
  description: 'Offer an on-screen link to an existing Reagent screen when the user asks to open or go to that screen. This does not navigate automatically, create a draft, read records, or save anything.',
  parameters: {
    type: 'object',
    properties: { workflow: { type: 'string', enum: liveVoiceWorkflows } },
    required: ['workflow'],
    additionalProperties: false,
  },
} as const;

export const WORKSPACE_VOICE_TOOL = {
  type: 'function',
  name: 'ask_reagent_workspace',
  description: 'Ask the private Reagent workspace to read verified business data, use an approved read tool, or prepare a reviewable handoff. Use this for saved-chat context, current or private facts, searches, CRM, files, tasks, calendars, schedules, and every durable action.',
  parameters: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        description: 'A self-contained request containing the user’s current request and any relevant spoken context. Do not include unrelated conversation.',
      },
    },
    required: ['request'],
    additionalProperties: false,
  },
} as const;

const instructions = `You are Reagent in a private, temporary spoken conversation.
Reply directly, naturally, and briefly. Start speaking as soon as you know the answer. Handle greetings, conversational questions, arithmetic, and estimates based entirely on facts the user supplied yourself.
Call open_reagent_workflow immediately, without a preamble, when the user only wants to open an existing screen, such as Valuations. Use ask_reagent_workspace for saved-chat context, current or private facts, searches, CRM records, files, tasks, calendars, schedules, and durable work. Give a short spoken acknowledgement immediately before each ask_reagent_workspace call so the user hears that you are working. Make the request self-contained using only necessary spoken context. After either tool returns, speak its result faithfully and concisely. If a result says accepted_in_background, continue with the newest user message.
Never claim an action was saved or completed unless the tool explicitly verifies that. Reviewable handoffs are unsaved until the user reviews them. Say when a valuation uses fictional or synthetic facts and is only an unsaved indication. Do not read URLs or internal tool details aloud.`;

export function sessionUpdate(): Record<string, unknown> {
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      model: 'gpt-realtime-2.1-mini',
      instructions,
      output_modalities: ['audio'],
      parallel_tool_calls: false,
      reasoning: { effort: 'minimal' },
      max_output_tokens: 2_048,
      tool_choice: 'auto',
      tools: [NAVIGATION_VOICE_TOOL, WORKSPACE_VOICE_TOOL],
      tracing: null,
      audio: {
        input: { format: { type: 'audio/pcm', rate: 24_000 }, turn_detection: null },
        output: { format: { type: 'audio/pcm', rate: 24_000 }, voice: 'marin' },
      },
    },
  };
}

export type RealtimeVoiceOutput =
  | { kind: 'audio'; itemId: string }
  | { kind: 'tool'; itemId: string; callId: string; name: string; arguments: string };

export type RealtimeVoiceEvent =
  | { type: 'ready' }
  | { type: 'committed'; itemId: string }
  | { type: 'responseCreated'; responseId: string; turnKey?: string }
  | { type: 'pcm'; responseId: string; itemId: string; contentIndex: number; bytes: Uint8Array }
  | { type: 'done'; responseId: string; status: 'completed' | 'cancelled' | 'failed' | 'incomplete'; items: RealtimeVoiceOutput[]; invalidOutput?: true }
  | { type: 'error'; requestEventId?: string; code?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function boundedString(value: unknown, maximum = MAX_PROVIDER_ID_CHARS): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : undefined;
}

function nonnegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function decodeAudio(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || !value || value.length > Math.ceil(MAX_AUDIO_DELTA_BYTES / 3) * 4 + 4) return undefined;
  try {
    const binary = atob(value);
    if (!binary.length || binary.length > MAX_AUDIO_DELTA_BYTES || binary.length % 2 !== 0) return undefined;
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch { return undefined; }
}

function outputItems(value: unknown): RealtimeVoiceOutput[] {
  if (!Array.isArray(value) || value.length > MAX_RESPONSE_ITEMS) return [];
  const items: RealtimeVoiceOutput[] = [];
  for (const candidate of value) {
    const item = record(candidate);
    const itemId = boundedString(item?.id);
    if (!item || !itemId) continue;
    if (item.type === 'function_call') {
      const callId = boundedString(item.call_id);
      const name = boundedString(item.name, 128);
      const args = boundedString(item.arguments, MAX_TOOL_ARGUMENT_CHARS);
      if (callId && name && args) items.push({ kind: 'tool', itemId, callId, name, arguments: args });
      continue;
    }
    if (item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) continue;
    if (item.content.some(content => record(content)?.type === 'output_audio')) items.push({ kind: 'audio', itemId });
  }
  return items;
}

function parsedObject(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== 'string' || !data.length || data.length > MAX_PROVIDER_EVENT_CHARS) return undefined;
  try { return record(JSON.parse(data) as unknown); }
  catch { return undefined; }
}

export function parseRealtimeVoiceEvent(data: unknown): RealtimeVoiceEvent | undefined {
  const value = parsedObject(data);
  if (!value) return undefined;
  if (value.type === 'session.updated') return { type: 'ready' };
  if (value.type === 'input_audio_buffer.committed') {
    const itemId = boundedString(value.item_id);
    return itemId ? { type: 'committed', itemId } : undefined;
  }
  if (value.type === 'response.created') {
    const response = record(value.response);
    const responseId = boundedString(response?.id);
    if (!responseId) return undefined;
    const turnKey = boundedString(record(response?.metadata)?.voice_turn, 128);
    return { type: 'responseCreated', responseId, ...(turnKey ? { turnKey } : {}) };
  }
  if (value.type === 'response.output_audio.delta') {
    const responseId = boundedString(value.response_id);
    const itemId = boundedString(value.item_id);
    const contentIndex = nonnegativeInteger(value.content_index);
    const bytes = decodeAudio(value.delta);
    return responseId && itemId && contentIndex !== undefined && bytes
      ? { type: 'pcm', responseId, itemId, contentIndex, bytes } : undefined;
  }
  if (value.type === 'response.done') {
    const response = record(value.response);
    const responseId = boundedString(response?.id);
    const status = response?.status;
    if (!responseId || !['completed', 'cancelled', 'failed', 'incomplete'].includes(String(status))) return undefined;
    const output = response?.output;
    const items = outputItems(output);
    const validOutput = Array.isArray(output) && items.length === output.length;
    return {
      type: 'done', responseId, status: status as 'completed' | 'cancelled' | 'failed' | 'incomplete', items,
      ...(validOutput ? {} : { invalidOutput: true }),
    };
  }
  if (value.type === 'error') {
    const error = record(value.error);
    if (!error) return undefined;
    const requestEventId = boundedString(error.event_id);
    const code = typeof error.code === 'string' && /^[a-z0-9_]{1,64}$/u.test(error.code) ? error.code : undefined;
    return { type: 'error', ...(requestEventId ? { requestEventId } : {}), ...(code ? { code } : {}) };
  }
  return undefined;
}
