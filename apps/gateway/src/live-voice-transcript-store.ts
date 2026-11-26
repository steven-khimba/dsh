import { z } from 'zod';
import type { LiveVoiceTranscriptEntry, LiveVoiceTranscriptSink } from './live-voice-transcript-capture.js';
import type { WorkspaceStore } from './workspace-store.js';

const entrySchema = z.strictObject({
  speaker: z.enum(['user', 'assistant']),
  itemId: z.string().min(1).max(512),
  part: z.number().int().nonnegative(),
  turn: z.number().int().nonnegative(),
  order: z.number().int().nonnegative(),
  text: z.string().min(1).max(16_384),
  incomplete: z.literal(true).optional(),
});

const finishSchema = z.strictObject({
  status: z.enum(['complete', 'incomplete']),
  reason: z.string().min(1).max(512).optional(),
});

interface LiveVoiceTranscriptStoreOwner {
  start(sessionId: string, events: readonly unknown[]): Promise<void>;
  append(sessionId: string, events: readonly unknown[]): Promise<void>;
}

interface WorkspaceTranscriptOwner {
  store: WorkspaceStore;
  available(): boolean;
  admit(): Promise<void>;
  prepareArchive(sessionId: string): Promise<void>;
}

/** Bind transcript persistence to the existing private workspace owner. */
export function createWorkspaceLiveVoiceTranscript(owner: WorkspaceTranscriptOwner): LiveVoiceTranscriptSink {
  return new DurableLiveVoiceTranscript({
    start: async (sessionId, events) => {
      await owner.admit();
      if (!owner.available()) throw new Error('Workspace is unavailable');
      const existing = owner.store.session(sessionId);
      if (!existing) {
        owner.store.createSession({
          header: { id: sessionId, version: 4, createdAt: Date.now(), isSeeded: false, voiceTranscript: true },
          inheritedEventCount: 0,
        });
      } else if (existing.header.voiceTranscript !== true || existing.eventCount !== 0) {
        throw new Error('Voice transcript session is unavailable');
      }
      await owner.prepareArchive(sessionId);
      if (!owner.available()) throw new Error('Workspace is unavailable');
      owner.store.append(sessionId, [...events]);
    },
    append: async (sessionId, events) => {
      if (!owner.available()) throw new Error('Workspace is unavailable');
      owner.store.append(sessionId, [...events]);
    },
  });
}

/**
 * Serialises one opted-in call into an ordinary private conversation. The
 * owner is responsible for creating the session and preparing its trace
 * archive before the first events are appended.
 */
export class DurableLiveVoiceTranscript implements LiveVoiceTranscriptSink {
  private readonly sessionId = `voice-transcript-${crypto.randomUUID()}`;
  private readonly keys = new Set<string>();
  private readonly entries = new Map<string, LiveVoiceTranscriptEntry>();
  private tail: Promise<void> = Promise.resolve();
  private started = false;
  private nextSeq = 0;
  private finishing?: Promise<void>;

  constructor(private readonly owner: LiveVoiceTranscriptStoreOwner, private readonly timestamp = () => Date.now()) {}

  write(input: LiveVoiceTranscriptEntry): Promise<void> {
    if (this.finishing) return Promise.reject(new Error('Voice transcript is already finalised'));
    const entry = entrySchema.parse(input);
    const key = `${entry.speaker}:${entry.itemId}:${entry.part}`;
    if (this.keys.has(key)) return this.tail;
    return this.enqueue(async () => {
      if (this.keys.has(key)) return;
      await this.ensureStarted();
      await this.owner.append(this.sessionId, [{
        seq: this.nextSeq, time: this.timestamp(), type: 'plugin:reagent.voice/transcript-segment', ignorable: true,
        data: entry,
      }]);
      this.nextSeq += 1;
      this.keys.add(key);
      this.entries.set(key, entry);
    });
  }

  finish(input: { status: 'complete' | 'incomplete'; reason?: string }): Promise<void> {
    if (this.finishing) return this.finishing;
    const result = finishSchema.parse(input);
    this.finishing = this.enqueue(async () => {
      await this.ensureStarted();
      const time = this.timestamp();
      const title = result.status === 'complete' ? 'Live voice call' : 'Live voice call (incomplete transcript)';
      const segments = [...this.entries.values()].sort((left, right) => left.turn - right.turn || left.order - right.order
        || left.speaker.localeCompare(right.speaker) || left.part - right.part || left.itemId.localeCompare(right.itemId));
      const events = segments.map((entry, offset) => this.message(entry, this.nextSeq + offset));
      events.push(
        { seq: this.nextSeq + events.length, time, type: 'session/title', data: { title } },
        { seq: this.nextSeq + events.length + 1, time, type: 'plugin:reagent.voice/transcript-status', ignorable: true, data: result },
      );
      await this.owner.append(this.sessionId, events);
      this.nextSeq += events.length;
    });
    return this.finishing;
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async ensureStarted(): Promise<void> {
    if (this.started) return;
    const time = this.timestamp();
    const events = [
      { seq: 0, time, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
      { seq: 1, time, type: 'plugin:reagent.voice/transcript-status', ignorable: true, data: { status: 'capturing' } },
    ];
    await this.owner.start(this.sessionId, events);
    this.nextSeq = events.length;
    this.started = true;
  }

  private message(entry: LiveVoiceTranscriptEntry, seq: number): Record<string, unknown> {
    const metadata = {
      itemId: entry.itemId, part: entry.part, turn: entry.turn, order: entry.order,
      ...(entry.incomplete ? { incomplete: true } : {}),
    };
    if (entry.speaker === 'user') {
      return {
        seq, time: this.timestamp(), type: 'user/message', surfaceOp: 'append',
        data: {
          id: `voice-user-${entry.itemId}-${entry.part}`, role: 'user',
          content: [{ type: 'text', text: entry.text }], source: { kind: 'user' }, voiceTranscript: metadata,
        },
      };
    }
    return {
      seq, time: this.timestamp(), type: 'assistant/message', surfaceOp: 'append',
      data: {
        message: {
          id: `voice-assistant-${entry.itemId}-${entry.part}`, role: 'assistant',
          source: { kind: 'model', provider: 'openai', model: 'gpt-realtime-2.1-mini' },
          content: [{ type: 'text', text: entry.text }],
        },
        interrupted: entry.incomplete === true, voiceTranscript: metadata,
      },
    };
  }
}
