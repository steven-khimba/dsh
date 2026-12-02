import { z } from 'zod';
import { REALTIME_VOICE_MODEL } from './live-voice-realtime.js';
import type { LiveVoiceTranscriptEntry, LiveVoiceTranscriptSink } from './live-voice-transcript-capture.js';
import type { WorkspaceStore } from './workspace-store.js';
import { voiceTranscriptSettlement, workspaceDirectory } from './workspace-voice-history-metadata.js';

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
  scheduleArchive?(sessionId: string): Promise<void>;
  armRecovery?(sessionId: string, urgency: 'abandoned' | 'failed'): Promise<void>;
  disarmRecovery?(sessionId: string): Promise<void>;
}

interface WorkspaceTranscriptOwner {
  store: WorkspaceStore;
  available(): boolean;
  admit(): Promise<void>;
  prepareArchive(sessionId: string): Promise<void>;
  scheduleArchive(sessionId: string): Promise<void>;
  armRecovery(sessionId: string, urgency: 'abandoned' | 'failed'): Promise<void>;
  disarmRecovery(sessionId: string): Promise<void>;
}

const RECOVERY_EVENT_LIMIT = 1_024;
// A transcript younger than the ten-minute call plus two-minute drain window
// can still belong to a connection whose cleanup is completing during redial.
export const LIVE_VOICE_TRANSCRIPT_ABANDONED_MS = 13 * 60 * 1_000;

export type LiveVoiceTranscriptRecovery = 'recovered' | 'terminal' | 'absent' | 'too_young' | 'invalid' | 'failed';

function transcriptMessage(entry: LiveVoiceTranscriptEntry, seq: number, time: number): Record<string, unknown> {
  const metadata = {
    itemId: entry.itemId, part: entry.part, turn: entry.turn, order: entry.order,
    ...(entry.incomplete ? { incomplete: true } : {}),
  };
  if (entry.speaker === 'user') {
    return {
      seq, time, type: 'user/message', surfaceOp: 'append',
      data: {
        id: `voice-user-${entry.itemId}-${entry.part}`, role: 'user',
        content: [{ type: 'text', text: entry.text }], source: { kind: 'user' }, voiceTranscript: metadata,
      },
    };
  }
  return {
    seq, time, type: 'assistant/message', surfaceOp: 'append',
    data: {
      ...voiceTranscriptSettlement(entry.turn),
      message: {
        id: `voice-assistant-${entry.itemId}-${entry.part}`, role: 'assistant',
        source: { kind: 'model', provider: 'openai', model: REALTIME_VOICE_MODEL },
        content: [{ type: 'text', text: entry.text }],
      },
      interrupted: entry.incomplete === true, voiceTranscript: metadata,
    },
  };
}

/** Finalise one bounded capture. The caller must separately fence its active owner. */
export function recoverLiveVoiceTranscript(
  store: WorkspaceStore,
  sessionId: string,
  { now = Date.now(), minimumAgeMs = LIVE_VOICE_TRANSCRIPT_ABANDONED_MS } = {},
): LiveVoiceTranscriptRecovery {
  const session = store.sessionSummary(sessionId);
  if (!session) return 'absent';
  if (session.header.voiceTranscript !== true
    || typeof session.header.createdAt !== 'number' || !Number.isFinite(session.header.createdAt)
    || session.eventCount > RECOVERY_EVENT_LIMIT) return 'invalid';
  if (now - session.header.createdAt < minimumAgeMs) return 'too_young';
  const events = session.eventCount ? store.readEvents(session.header.id, 0, session.eventCount) : [];
  let capturing = false;
  let terminal = false;
  const entries = new Map<string, LiveVoiceTranscriptEntry>();
  for (const value of events) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const event = value as { type?: unknown; data?: unknown };
    if (event.type === 'plugin:reagent.voice/transcript-status'
      && typeof event.data === 'object' && event.data !== null && !Array.isArray(event.data)) {
      const status = (event.data as { status?: unknown }).status;
      if (status === 'capturing') capturing = true;
      if (status === 'complete' || status === 'incomplete') terminal = true;
    }
    if (event.type !== 'plugin:reagent.voice/transcript-segment') continue;
    const parsed = entrySchema.safeParse(event.data);
    if (!parsed.success) continue;
    const entry = parsed.data;
    entries.set(`${entry.speaker}:${entry.itemId}:${entry.part}`, entry);
  }
  if (terminal) return 'terminal';
  // The session row is committed before trace preparation. If preparation was
  // interrupted, restore the canonical opening events before terminalising it.
  // WorkspaceStore.append makes this exact prefix safe to retry after a lost
  // response. A non-empty log without its capturing marker is not ours to mend.
  const partialStart = session.eventCount === 0;
  if (!capturing && !partialStart) return 'invalid';
  const ordered = [...entries.values()].sort((left, right) => left.turn - right.turn || left.order - right.order
    || left.speaker.localeCompare(right.speaker) || left.part - right.part || left.itemId.localeCompare(right.itemId));
  const appended: Record<string, unknown>[] = partialStart ? [
    { seq: 0, time: now, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
    { seq: 1, time: now, type: 'plugin:reagent.voice/transcript-status', ignorable: true, data: { status: 'capturing' } },
  ] : [];
  appended.push(...ordered.map((entry, offset) => transcriptMessage(entry, session.eventCount + appended.length + offset, now)));
  appended.push(
    { seq: session.eventCount + appended.length, time: now, type: 'session/title', data: { title: 'Live voice call (incomplete transcript)' } },
    { seq: session.eventCount + appended.length + 1, time: now, type: 'plugin:reagent.voice/transcript-status', ignorable: true,
      data: { status: 'incomplete', reason: 'recovered_after_interruption' } },
  );
  try {
    // WorkspaceStore.append compares an overlapping prefix byte-for-byte and
    // appends only a contiguous suffix, making duplicate callbacks idempotent.
    store.append(session.header.id, appended);
    return 'recovered';
  } catch {
    console.warn('live_voice_transcript_status', { status: 'recovery_failed' });
    return 'failed';
  }
}

export type LegacyLiveVoiceTranscriptRecovery = { sessionId: string; notBefore: number };

/** One-time compatibility discovery for captures created before durable intents. */
export function legacyLiveVoiceTranscriptRecoveries(store: WorkspaceStore): LegacyLiveVoiceTranscriptRecovery[] {
  return store.listSessions().filter(session => session.header.voiceTranscript === true
    && (session.eventCount === 0 || session.title === 'Live voice call (transcription in progress)')
    && typeof session.header.createdAt === 'number' && Number.isFinite(session.header.createdAt)
    && session.eventCount <= RECOVERY_EVENT_LIMIT)
    .map(session => ({
      sessionId: session.header.id,
      notBefore: Number(session.header.createdAt) + LIVE_VOICE_TRANSCRIPT_ABANDONED_MS,
    }))
    .sort((left, right) => left.notBefore - right.notBefore || left.sessionId.localeCompare(right.sessionId));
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
          header: { id: sessionId, version: 4, createdAt: Date.now(), cwd: workspaceDirectory, isSeeded: false, voiceTranscript: true },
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
    scheduleArchive: sessionId => owner.scheduleArchive(sessionId),
    armRecovery: (sessionId, urgency) => owner.armRecovery(sessionId, urgency),
    disarmRecovery: sessionId => owner.disarmRecovery(sessionId),
  });
}

/**
 * Serialises one opted-in call into an ordinary private conversation. The
 * owner is responsible for creating the session and preparing its trace
 * archive before the first events are appended.
 */
export class DurableLiveVoiceTranscript implements LiveVoiceTranscriptSink {
  readonly sessionId = `voice-transcript-${crypto.randomUUID()}`;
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
      await this.scheduleArchiveRecovery();
    });
  }

  finish(input: { status: 'complete' | 'incomplete'; reason?: string }): Promise<void> {
    if (this.finishing) return this.finishing;
    const result = finishSchema.parse(input);
    const attempt = this.enqueue(async () => {
      await this.ensureStarted();
      const time = this.timestamp();
      const title = result.status === 'complete' ? 'Live voice call' : 'Live voice call (incomplete transcript)';
      const segments = [...this.entries.values()].sort((left, right) => left.turn - right.turn || left.order - right.order
        || left.speaker.localeCompare(right.speaker) || left.part - right.part || left.itemId.localeCompare(right.itemId));
      const events = segments.map((entry, offset) => transcriptMessage(entry, this.nextSeq + offset, this.timestamp()));
      events.push(
        { seq: this.nextSeq + events.length, time, type: 'session/title', data: { title } },
        { seq: this.nextSeq + events.length + 1, time, type: 'plugin:reagent.voice/transcript-status', ignorable: true, data: result },
      );
      await this.owner.append(this.sessionId, events);
      this.nextSeq += events.length;
      if (await this.scheduleArchiveRecovery()) {
        try { await this.owner.disarmRecovery?.(this.sessionId); }
        catch { console.warn('live_voice_transcript_status', { status: 'recovery_disarm_failed' }); }
      }
    });
    this.finishing = attempt;
    void attempt.catch(() => {
      if (this.finishing === attempt) this.finishing = undefined;
      this.owner.armRecovery?.(this.sessionId, 'failed').catch(() => {
        console.warn('live_voice_transcript_status', { status: 'recovery_schedule_failed' });
      });
    });
    return attempt;
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async scheduleArchiveRecovery(): Promise<boolean> {
    try {
      await this.owner.scheduleArchive?.(this.sessionId);
      return true;
    } catch {
      console.warn('live_voice_transcript_status', { status: 'archive_schedule_failed' });
      try { await this.owner.armRecovery?.(this.sessionId, 'failed'); }
      catch { console.warn('live_voice_transcript_status', { status: 'recovery_schedule_failed' }); }
      return false;
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.started) return;
    const time = this.timestamp();
    const events = [
      { seq: 0, time, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
      { seq: 1, time, type: 'plugin:reagent.voice/transcript-status', ignorable: true, data: { status: 'capturing' } },
    ];
    // Persist the recovery owner before exposing any session state. A process
    // loss after the session/events commit then still has an independent wake.
    await this.owner.armRecovery?.(this.sessionId, 'abandoned');
    try {
      await this.owner.start(this.sessionId, events);
    } catch (error) {
      // A row may already exist if trace preparation failed. Retry that partial
      // start promptly rather than waiting for the normal abandonment window.
      try { await this.owner.armRecovery?.(this.sessionId, 'failed'); }
      catch { console.warn('live_voice_transcript_status', { status: 'recovery_schedule_failed' }); }
      throw error;
    }
    this.nextSeq = events.length;
    this.started = true;
  }

}
