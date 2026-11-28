export interface LiveVoiceTranscriptEntry {
  speaker: 'user' | 'assistant';
  itemId: string;
  part: number;
  turn: number;
  order: number;
  text: string;
  incomplete?: true;
}

export interface LiveVoiceTranscriptSink {
  readonly sessionId?: string;
  write(entry: LiveVoiceTranscriptEntry): Promise<void>;
  finish(result: { status: 'complete' | 'incomplete'; reason?: string }): Promise<void>;
}

interface Segment extends LiveVoiceTranscriptEntry {
  responseId?: string;
  terminal: boolean;
  truncated: boolean;
  queued?: true;
}

const MAX_SEGMENTS = 512;
const MAX_SEGMENT_CHARS = 16_384;
const MAX_CALL_CHARS = 512 * 1024;

/** Collects asynchronously delivered speech text without holding up the audio path. */
export class LiveVoiceTranscriptCapture {
  private readonly segments = new Map<string, Segment>();
  private readonly responses = new Map<string, { turn: number; completed?: boolean }>();
  private readonly listeners = new Set<() => void>();
  private pendingWrite: Promise<void> = Promise.resolve();
  private finished?: Promise<void>;
  private finalising?: Promise<void>;
  private sealed = false;
  private chars = 0;
  private incomplete = false;

  constructor(private readonly sink: LiveVoiceTranscriptSink) {}

  response(responseId: string, turn: number): void {
    if (this.sealed) return;
    if (this.responses.size < MAX_SEGMENTS) this.responses.set(responseId, { turn });
  }

  completeResponse(responseId: string, completed: boolean): void {
    if (this.sealed) return;
    const response = this.responses.get(responseId);
    if (!response) return;
    response.completed = completed;
    for (const segment of this.segments.values()) {
      if (segment.responseId === responseId && segment.terminal) this.queueWrite(segment, !completed);
    }
  }

  expect(speaker: LiveVoiceTranscriptEntry['speaker'], itemId: string, part: number, turn: number, responseId?: string): void {
    if (this.sealed) return;
    const key = this.key(speaker, itemId, part);
    if (this.segments.has(key)) return;
    if (this.segments.size >= MAX_SEGMENTS) return this.markIncomplete();
    this.segments.set(key, { speaker, itemId, part, turn, responseId, order: this.segments.size, text: '', terminal: false, truncated: false });
  }

  record(input: { speaker: LiveVoiceTranscriptEntry['speaker']; itemId: string; part: number;
    responseId?: string; text?: string; phase: 'delta' | 'complete' | 'failed' }): void {
    if (this.sealed) return;
    const key = this.key(input.speaker, input.itemId, input.part);
    const response = input.responseId === undefined ? undefined : this.responses.get(input.responseId);
    if (input.speaker === 'assistant' && response) this.expect(input.speaker, input.itemId, input.part, response.turn, input.responseId);
    const segment = this.segments.get(key);
    if (!segment || segment.terminal) return;
    if (input.text !== undefined) {
      const previous = segment.text.length;
      const text = input.phase === 'delta' ? segment.text + input.text : input.text;
      segment.text = text.slice(0, Math.min(MAX_SEGMENT_CHARS, MAX_CALL_CHARS - this.chars + previous));
      this.chars += segment.text.length - previous;
      if (input.phase === 'complete' || !segment.truncated) segment.truncated = segment.text.length < text.length;
    }
    if (input.phase === 'delta') return;
    segment.terminal = true;
    const incomplete = input.phase === 'failed' || segment.truncated;
    if (!response || response.completed !== undefined) this.queueWrite(segment, incomplete || response?.completed === false);
    for (const listener of this.listeners) listener();
  }

  markIncomplete(): void { this.incomplete = true; }

  async waitForFinal(timeoutMs: number, pendingCommit?: Promise<void>): Promise<void> {
    if (!pendingCommit && !this.hasUnfinished()) return;
    await new Promise<void>(resolve => {
      let commitConfirmed = !pendingCommit;
      const finish = () => {
        clearTimeout(timer);
        this.listeners.delete(onProgress);
        resolve();
      };
      const onProgress = () => { if (commitConfirmed && !this.hasUnfinished()) finish(); };
      const timer = setTimeout(finish, timeoutMs);
      this.listeners.add(onProgress);
      const completeCommit = () => { commitConfirmed = true; onProgress(); };
      if (pendingCommit) pendingCommit.then(completeCommit, () => { this.markIncomplete(); completeCommit(); });
    });
  }

  finalise(reason: () => string, graceMs = 0, beforeFinish?: () => void, pendingCommit?: Promise<void>): Promise<void> {
    if (this.finalising) return this.finalising;
    this.finalising = (async () => {
      if (graceMs > 0) await this.waitForFinal(graceMs, pendingCommit);
      beforeFinish?.();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await this.finish(reason());
          return;
        } catch {
          if (attempt === 0) await new Promise(resolve => { setTimeout(resolve, 100); });
        }
      }
      console.warn('live_voice_transcript_status', { status: 'persistence_failed' });
    })();
    return this.finalising;
  }

  finish(reason: string): Promise<void> {
    if (this.finished) return this.finished;
    this.sealed = true;
    for (const segment of this.segments.values()) {
      if (!segment.queued) this.queueWrite(segment, true);
    }
    const attempt = this.pendingWrite.then(() => this.sink.finish({
      status: this.incomplete ? 'incomplete' : 'complete', reason,
    }));
    this.finished = attempt;
    void attempt.catch(() => {
      if (this.finished === attempt) this.finished = undefined;
    });
    return attempt;
  }

  private hasUnfinished(): boolean {
    for (const segment of this.segments.values()) if (!segment.terminal) return true;
    return false;
  }

  private queueWrite(segment: Segment, incomplete: boolean): void {
    if (segment.queued) return;
    segment.queued = true;
    incomplete ||= segment.truncated;
    if (incomplete) this.markIncomplete();
    const { speaker, itemId, part, turn, order, text } = segment;
    if (!text.trim()) return;
    this.pendingWrite = this.pendingWrite.then(() => this.sink.write({
      speaker, itemId, part, turn, order, text, ...(incomplete ? { incomplete: true } : {}),
    })).catch(() => this.markIncomplete());
  }

  private key(speaker: LiveVoiceTranscriptEntry['speaker'], itemId: string, part: number): string {
    return `${speaker}:${itemId}:${part}`;
  }
}
