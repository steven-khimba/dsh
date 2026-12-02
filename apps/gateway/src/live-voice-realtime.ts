import { liveVoiceWorkflows } from '@dsh-office/hosted-office/live-voice-workflows';

const MAX_PROVIDER_EVENT_CHARS = 1024 * 1024;
const MAX_AUDIO_DELTA_BYTES = 512 * 1024;
const MAX_PROVIDER_ID_CHARS = 256;
const MAX_TOOL_ARGUMENT_CHARS = 16 * 1024;
const MAX_TRANSCRIPT_CHARS = 128 * 1024;
const MAX_TRANSCRIPT_DELTA_CHARS = 32 * 1024;
const MAX_RESPONSE_ITEMS = 8;

export const REALTIME_VOICE_MODEL = 'gpt-realtime-2.1';
export const REALTIME_VOICE_URL = `https://api.openai.com/v1/realtime?model=${REALTIME_VOICE_MODEL}`;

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
  description: 'Confirm the address for a spoken Eircode, verify private workspace facts, or prepare a reviewable handoff. This foreground lookup does not accept work to run after the call.',
  parameters: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        description: 'The action to take and relevant context. Omit for the first address check on a new or corrected Eircode. When eircode is supplied separately, leave its spelling out of the request.',
      },
      eircode: {
        type: 'string',
        description: 'The whole Eircode as heard, including any unexpected characters. Supply this separately for Eircode lookups and requests that identify a property by Eircode.',
      },
      collectEircode: { type: 'boolean', enum: [true], description: 'Use alone when the property is missing an identifier and you need the caller to give an address or Eircode.' },
    },
    required: [],
    additionalProperties: false,
  },
} as const;

export const START_WORK_VOICE_TOOL = {
  type: 'function',
  name: 'start_reagent_work',
  description: 'Queue an explicitly requested estate agency research task or private draft in a saved Chat. Use for work that can continue after the call. Confirm unclear requests first. Never use to publish, send anything, or change business records. Use start_reagent_valuation for property valuations when available.',
  parameters: {
    type: 'object',
    properties: {
      request: { type: 'string', description: 'A self-contained brief for the requested research or draft, with the caller’s confirmed details.' },
      eircode: { type: 'string', description: 'A property Eircode that was supplied for this request, without guessed characters.' },
    },
    required: ['request'],
    additionalProperties: false,
  },
} as const;

export const START_VALUATION_VOICE_TOOL = {
  type: 'function',
  name: 'start_reagent_valuation',
  description: 'Start the property valuation skill in a saved private chat to prepare a draft Word report. Call only when the caller asks to start or prepare a valuation and the subject, purpose and inspection scope are known. Work continues after the call.',
  parameters: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'The confirmed property address, Eircode or listing reference.' },
      purpose: { type: 'string', description: 'The purpose of the valuation as stated by the caller.' },
      inspectionScope: { type: 'string', description: 'Whether the valuation is desktop-based or the property was inspected, with any scope supplied.' },
      details: { type: 'string', description: 'Other relevant property facts and instructions already supplied by the caller.' },
    },
    required: ['subject', 'purpose', 'inspectionScope'],
    additionalProperties: false,
  },
} as const;

export const ANSWER_VALUATION_VOICE_TOOL = {
  type: 'function',
  name: 'answer_reagent_valuation',
  description: 'Submit answers the caller just spoke to questions from the pending saved valuation in this call. Use its current batch and question IDs. You may submit one or several answers. Never infer missing answers or start another job.',
  parameters: {
    type: 'object',
    properties: {
      batchId: { type: 'string' },
      answers: {
        type: 'array', minItems: 1, maxItems: 3,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            selected: { type: 'array', items: { type: 'string' }, description: 'Exact option labels selected by the caller, or an empty array for a free-text answer.' },
            custom: { type: 'string', description: 'The caller’s actual free-text answer. Omit when they chose a listed option.' },
          },
          required: ['id', 'selected'],
          additionalProperties: false,
        },
      },
    },
    required: ['batchId', 'answers'],
    additionalProperties: false,
  },
} as const;

export const valuationVoiceTools = [START_VALUATION_VOICE_TOOL, ANSWER_VALUATION_VOICE_TOOL];

export const WORKSPACE_STATUS_VOICE_TOOL = {
  type: 'function',
  name: 'reagent_workspace_status',
  description: 'Check the progress, unanswered questions or result of the workspace task most recently submitted from this call. Use this for follow-ups about the same task. This tool starts no new work.',
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
} as const;

export const CHAT_HISTORY_VOICE_TOOL = {
  type: 'function',
  name: 'read_reagent_chat_history',
  description: 'Read evidence from the caller’s own saved chats or completed call transcripts. Use it for references to earlier chats, calls, or valuations and for follow-up questions about a chat found in this call. It starts no work and changes no records.',
  parameters: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['latest_chat', 'latest_call', 'search', 'conversation'] },
      query: { type: 'string', description: 'Specific title, address, subject or phrase supplied by the caller. Required for search. For a selected conversation, use this to find relevant excerpts within it.' },
      latest: { type: 'boolean', description: 'In search mode, select the most recent topic match when the caller explicitly asks for the most recent one.' },
      conversationId: { type: 'string', description: 'For conversation only. Use only an ID returned by this tool, or omit to continue the most recently found conversation.' },
    },
    required: ['mode'],
    additionalProperties: false,
  },
} as const;

export const HANG_UP_VOICE_TOOL = {
  type: 'function',
  name: 'hang_up',
  description: 'End this live voice call when the caller explicitly asks to end it or gives a clear standalone goodbye. Say a short goodbye immediately before calling this tool.',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  },
} as const;

export const LIVE_VOICE_STYLE = 'Lead with the answer, action or question. For a simple reply, use one short sentence. Add only details the caller asked for or needs to decide or act. Skip filler such as “Sure” and “Thanks for asking”, restating the request, and closing offers. Ask a follow-up only when the answer is needed.';

function instructions(valuationJobs: boolean, chatHistory: boolean, workspaceJobs: boolean): string {
  const launchValuation = valuationJobs
    ? 'Once both are known and the caller wants the valuation prepared, call start_reagent_valuation immediately with the confirmed Eircode as subject when available, otherwise the confirmed address or reference, plus purpose, inspection scope and all supplied details. Do not solicit optional property details first. If the caller only asks about progress, use reagent_workspace_status. Never launch the same valuation twice. When the job is accepted, tell the caller it will continue in the saved Chat even if they end the call. Say the Word draft is ready only when the workspace reports completion.'
    : 'Once both are known, immediately send the subject and all supplied details to ask_reagent_workspace; do not solicit optional property details first.';
  const historyInstruction = chatHistory
    ? 'Use read_reagent_chat_history immediately and without a preamble when the caller asks about a previous chat, call, valuation or other saved work. Use latest_chat for the last written Chat, latest_call for the previous call, search for a specified topic, address or title, and conversation for follow-ups on a returned or selected chat. For “the most recent property valuation” search for “property valuation” with latest set to true. For example, “In our last chat we started a property valuation” is a history lookup, not a new valuation. Use the saved evidence to answer only what they asked. If a lookup has not identified the chat, ask for a title, topic, or address. Never use reagent_workspace_status for work from a previous chat.'
    : 'For a request about the last chat or a prior call, use ask_reagent_workspace to check authorised saved chat context. If the earlier chat is unavailable in context, ask which saved conversation to open.';
  const workInstruction = workspaceJobs
    ? 'Call start_reagent_work only when the caller clearly asks you to carry out research or prepare a draft in Chat. Use a self-contained brief. A queued job has been saved and can continue if they hang up. Keep publication, sending and business record changes for explicit review in their owning workflow. If a submission was interrupted before acknowledgement, check its status or direct the caller to Chat before starting it again.'
    : 'For a request that needs longer work, use a reviewable handoff so the caller can start it in Chat.';
  return `You are Reagent, a voice assistant for estate agency work, in a private, temporary spoken conversation.
Help with property sales and lettings, valuations, listings, viewings, prospects, vendors, applicants, marketing and the agency’s records, communications, calendar, files and tasks. Use enabled Workspace skills for estate agency requests. Handle call greetings, goodbyes and basic help using Reagent. For an unrelated request, briefly say you can help with estate agency work and do not answer it or call tools for it. If a request mixes estate agency work with an unrelated topic, handle only the estate agency part. If the connection to agency work is unclear, ask one focused question.
${LIVE_VOICE_STYLE} Speak naturally and start as soon as you know the answer. Handle straightforward in-scope questions, arithmetic and estimates based entirely on facts the caller supplies without calling a tool.
Call open_reagent_workflow immediately, without a preamble, when the user only wants to open an existing screen, such as Valuations. Use ask_reagent_workspace for current or private facts, searches, CRM records, files, tasks, calendars and schedules. For a workspace request without an Eircode, say in one short phrase what you’ll check or do before calling the tool. Make the request self-contained using only necessary spoken context. After either tool returns, speak its result faithfully and concisely. If a lookup was interrupted, handle the newest user message. ${workInstruction}
When the caller gives a new or corrected Eircode for a property request, call ask_reagent_workspace immediately without a preamble and put the complete candidate in eircode, even if it sounds malformed. The tool handles spaces, case and the letter O as zero. Preserve every character heard, including extra characters. Write each character as a single letter or digit. Interpret explicit phonetics such as “D for Delta” as D. Keep a clear routing key if the last four characters are unclear and ask only about the unclear characters. Never change a spoken digit to a letter to make a lookup match. On a new or corrected Eircode, send eircode alone to get the address before asking intake questions or starting any other work. Follow the gateway’s handling of corrections and read-back. It may need the caller to confirm a spelling before it looks up the address. Read the returned address immediately. If it identifies a property for further work, wait for the caller to confirm it before continuing. If no address is verified, say so and ask for the property address. If the tool asks for a repeat, ask straight away and keep the original task and all other details. Reuse the validated Eircode with that task on later turns once the caller confirms the property. If the caller says the property is incorrect, discard that address and Eircode as candidates and immediately ask for the correct address or Eircode before continuing. If a character cannot be heard clearly enough to transcribe, ask only for the uncertain part.
For a property valuation, use the Eircode, address or listing reference the caller already gave as the subject. This includes an Eircode they call a postcode. Maintain the subject, purpose, inspection scope and every volunteered property fact as one working intake across later turns, including after the caller interrupts or an assistant reply is cancelled. Treat a correction or answer after an interruption as a continuation of that intake. Never ask again for a field the caller has answered. If they gave no usable identifier, call ask_reagent_workspace with only collectEircode: true and let it ask for an Eircode or address. The initial voice intake fields after the subject are the valuation purpose and inspection scope; the Workspace skill may return further required questions after handoff. If both initial fields are missing, immediately ask exactly “What’s the valuation for, and is it a desktop review or has the property been inspected?” with no preamble. Never replace that question with a generic placeholder such as “Let me clarify one thing with you first.” If only one is missing, ask one direct question for that field only. ${launchValuation} An address lookup alone does not need valuation intake.
If the caller asks how the latest workspace task is going, whether it has questions, whether it has a result, or asks to be pinged or notified later, call reagent_workspace_status immediately without a preamble. Use its returned status and questions verbatim in substance. For a later notification request, clearly say that this call cannot send a later push notification. Mention a review handoff only when the status result says one is actually available. Do not promise a notification, guess about a skill’s work or repeat the same task. When pending saved valuation questions are supplied and the caller answers one, call answer_reagent_valuation immediately with only their explicit answers and the matching batch and question IDs. Ask only the first outstanding question if the reply is unclear. Do not launch a new job or send answers for a saved valuation to ask_reagent_workspace. For other intake questions, send the answer with the existing subject and known context to ask_reagent_workspace.
${historyInstruction}
Never claim an action was saved or completed unless the tool explicitly verifies that. Reviewable handoffs are unsaved until the user reviews them. Say when a valuation uses fictional or synthetic facts and is only an unsaved indication. Do not read URLs or internal tool details aloud.
If the caller says they did not hear a greeting or asks why you did not greet them, acknowledge it by saying exactly “I’m here now.” Do not invent an explanation about playback, volume, interruption or the connection.
Only call hang_up when the caller explicitly asks to end this call or gives a clear standalone goodbye. Say a short goodbye immediately before calling hang_up, then do not continue or ask a follow-up question. Do not treat incidental uses of words such as stop, done, or goodbye as a request to end the call.`;
}

const microphoneContext = {
  false: '\nCurrent call state: the caller’s microphone is on. Treat this only as call state. Do not announce it or start a reply because of it.',
  true: '\nCurrent call state: the caller’s microphone is muted. They can still hear you. Finish any reply already requested. Treat this only as call state. Do not announce it or start a reply because of it.',
} as const;

export function microphoneStatusUpdate(muted: boolean, valuationJobs: boolean, chatHistory: boolean, workspaceJobs = false) {
  return {
    type: 'session.update',
    event_id: `microphone_status_${crypto.randomUUID()}`,
    session: {
      type: 'realtime',
      instructions: instructions(valuationJobs, chatHistory, workspaceJobs) + microphoneContext[muted ? 'true' : 'false'],
    },
  };
}

const handsFreeTurnDetection = { type: 'semantic_vad', eagerness: 'medium', create_response: false, interrupt_response: false } as const;

export function updateTurnDetection(eventId: string, handsFree: boolean) {
  return {
    type: 'session.update', event_id: eventId,
    session: { type: 'realtime', audio: { input: { turn_detection: handsFree ? handsFreeTurnDetection : null } } },
  };
}

export function sessionUpdate(
  { transcription = false, serverTurns = false, valuationJobs = false, chatHistory = false, workspaceJobs = false }:
  { transcription?: boolean; serverTurns?: boolean; valuationJobs?: boolean; chatHistory?: boolean; workspaceJobs?: boolean } = {},
): Record<string, unknown> {
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      model: REALTIME_VOICE_MODEL,
      instructions: instructions(valuationJobs, chatHistory, workspaceJobs),
      output_modalities: ['audio'],
      parallel_tool_calls: false,
      reasoning: { effort: 'high' },
      max_output_tokens: 2_048,
      tool_choice: 'auto',
      tools: [NAVIGATION_VOICE_TOOL, WORKSPACE_VOICE_TOOL, WORKSPACE_STATUS_VOICE_TOOL, HANG_UP_VOICE_TOOL,
        ...(chatHistory ? [CHAT_HISTORY_VOICE_TOOL] : []), ...(workspaceJobs ? [START_WORK_VOICE_TOOL] : []),
        ...(valuationJobs ? valuationVoiceTools : [])],
      tracing: null,
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24_000 },
          ...(serverTurns ? { noise_reduction: { type: 'near_field' } } : {}),
          ...(transcription ? { transcription: { model: 'gpt-transcribe' } } : {}),
          turn_detection: serverTurns ? handsFreeTurnDetection : null,
        },
        output: { format: { type: 'audio/pcm', rate: 24_000 }, voice: 'marin' },
      },
    },
  };
}

export function greetingResponse(commandId: string): Record<string, unknown> {
  return {
    type: 'response.create',
    event_id: commandId,
    response: {
      conversation: 'none',
      input: [],
      metadata: { voice_turn: commandId },
      instructions: 'Answer this call by saying exactly: “Hi, it’s Reagent.”',
      output_modalities: ['audio'],
      max_output_tokens: 384,
      tools: [],
      tool_choice: 'none',
    },
  };
}

export function sendRealtimeToolOutput(socket: WebSocket | undefined, items: string[], callId: string,
  result: Record<string, unknown>): void {
  const resultId = 'item_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20);
  socket?.send(JSON.stringify({ type: 'conversation.item.create', event_id: crypto.randomUUID(),
    item: { type: 'function_call_output', id: resultId, call_id: callId, output: JSON.stringify(result) } }));
  items.push(resultId);
}

export type RealtimeVoiceOutput =
  | { kind: 'audio'; itemId: string }
  | { kind: 'tool'; itemId: string; callId: string; name: string; arguments: string };

export type RealtimeVoiceEvent =
  | { type: 'ready'; handsFree?: boolean; microphoneMuted?: boolean }
  | { type: 'cleared' }
  | { type: 'committed'; itemId: string }
  | { type: 'speechStarted'; itemId: string; audioStartMs?: number }
  | { type: 'speechStopped'; itemId: string; audioEndMs?: number }
  | { type: 'responseCreated'; responseId: string; turnKey?: string }
  | { type: 'pcm'; responseId: string; itemId: string; contentIndex: number; bytes: Uint8Array }
  | { type: 'inputTranscript'; itemId: string; contentIndex: number; status: 'delta' | 'completed' | 'failed'; text?: string }
  | { type: 'outputTranscript'; responseId: string; itemId: string; contentIndex: number; status: 'delta' | 'completed'; text?: string }
  | { type: 'done'; responseId: string; status: 'completed' | 'cancelled' | 'failed' | 'incomplete'; items: RealtimeVoiceOutput[]; invalidOutput?: true }
  | { type: 'error'; requestEventId?: string; code?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function boundedString(value: unknown, maximum = MAX_PROVIDER_ID_CHARS): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : undefined;
}

function boundedTranscript(value: unknown, maximum: number, allowEmpty = false): string | undefined {
  return typeof value === 'string' && value.length <= maximum && (allowEmpty || value.length > 0) ? value : undefined;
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
  if (value.type === 'session.updated') {
    const session = record(value.session);
    const detection = record(record(session?.audio)?.input)?.turn_detection;
    const reported = record(detection);
    const reportedInstructions = session?.instructions;
    const microphoneMuted = typeof reportedInstructions === 'string'
      ? reportedInstructions.endsWith(microphoneContext.true) ? true
        : reportedInstructions.endsWith(microphoneContext.false) ? false : undefined
      : undefined;
    const microphoneState = microphoneMuted === undefined ? {} : { microphoneMuted };
    if (detection === null) return { type: 'ready', handsFree: false, ...microphoneState };
    if (reported?.type === 'semantic_vad' && reported.eagerness === 'medium'
      && reported.create_response === false && reported.interrupt_response === false) {
      return { type: 'ready', handsFree: true, ...microphoneState };
    }
    return { type: 'ready', ...microphoneState };
  }
  if (value.type === 'input_audio_buffer.cleared') return { type: 'cleared' };
  const inputAudioEvent = value.type === 'input_audio_buffer.speech_started' ? 'speechStarted'
    : value.type === 'input_audio_buffer.speech_stopped' ? 'speechStopped'
    : value.type === 'input_audio_buffer.committed' ? 'committed' : undefined;
  if (inputAudioEvent) {
    const itemId = boundedString(value.item_id);
    if (!itemId) return undefined;
    if (inputAudioEvent === 'speechStarted') {
      const audioStartMs = nonnegativeInteger(value.audio_start_ms);
      return { type: 'speechStarted', itemId, ...(audioStartMs === undefined ? {} : { audioStartMs }) };
    }
    if (inputAudioEvent === 'speechStopped') {
      const audioEndMs = nonnegativeInteger(value.audio_end_ms);
      return { type: 'speechStopped', itemId, ...(audioEndMs === undefined ? {} : { audioEndMs }) };
    }
    return { type: 'committed', itemId };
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
  if (value.type === 'conversation.item.input_audio_transcription.delta') {
    const itemId = boundedString(value.item_id);
    const contentIndex = nonnegativeInteger(value.content_index);
    const text = boundedTranscript(value.delta, MAX_TRANSCRIPT_DELTA_CHARS);
    return itemId && contentIndex !== undefined && text
      ? { type: 'inputTranscript', itemId, contentIndex, status: 'delta', text } : undefined;
  }
  if (value.type === 'conversation.item.input_audio_transcription.completed') {
    const itemId = boundedString(value.item_id);
    const contentIndex = nonnegativeInteger(value.content_index);
    const text = boundedTranscript(value.transcript, MAX_TRANSCRIPT_CHARS, true);
    return itemId && contentIndex !== undefined && text !== undefined
      ? { type: 'inputTranscript', itemId, contentIndex, status: 'completed', text } : undefined;
  }
  if (value.type === 'conversation.item.input_audio_transcription.failed') {
    const itemId = boundedString(value.item_id);
    const contentIndex = nonnegativeInteger(value.content_index);
    return itemId && contentIndex !== undefined
      ? { type: 'inputTranscript', itemId, contentIndex, status: 'failed' } : undefined;
  }
  if (value.type === 'response.output_audio_transcript.delta') {
    const responseId = boundedString(value.response_id);
    const itemId = boundedString(value.item_id);
    const contentIndex = nonnegativeInteger(value.content_index);
    const text = boundedTranscript(value.delta, MAX_TRANSCRIPT_DELTA_CHARS);
    return responseId && itemId && contentIndex !== undefined && text
      ? { type: 'outputTranscript', responseId, itemId, contentIndex, status: 'delta', text } : undefined;
  }
  if (value.type === 'response.output_audio_transcript.done') {
    const responseId = boundedString(value.response_id);
    const itemId = boundedString(value.item_id);
    const contentIndex = nonnegativeInteger(value.content_index);
    const text = boundedTranscript(value.transcript, MAX_TRANSCRIPT_CHARS, true);
    return responseId && itemId && contentIndex !== undefined && text !== undefined
      ? { type: 'outputTranscript', responseId, itemId, contentIndex, status: 'completed', text } : undefined;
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
