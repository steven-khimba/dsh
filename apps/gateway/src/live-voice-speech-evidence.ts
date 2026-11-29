const TRANSCRIPT_WAIT_MS = 400;
const MAX_TRACKED_ITEMS = 12;
const MAX_EVIDENCE_CHARS = 512;
const MAX_EVIDENCE_AGE_MS = 20_000;

type Evidence = {
  expiresAt: number;
  complete?: true;
  text?: string;
  pending?: { timer: ReturnType<typeof setTimeout>; promise: Promise<string | undefined>; resolve: (text?: string) => void };
};

/** Short-lived recognition evidence, keyed only by the provider item that supplied it. */
export class LiveVoiceSpeechEvidence {
  private readonly entries = new Map<string, Evidence>();

  track(itemId: string): Evidence {
    const current = this.entries.get(itemId);
    if (current && current.expiresAt >= Date.now()) return current;
    this.drop(itemId);
    const first = this.entries.keys().next().value;
    if (this.entries.size >= MAX_TRACKED_ITEMS && first) this.drop(first);
    const entry = { expiresAt: Date.now() + MAX_EVIDENCE_AGE_MS };
    this.entries.set(itemId, entry);
    return entry;
  }

  record(itemId: string, text: string | undefined): void {
    const entry = this.track(itemId);
    if (entry.complete) return;
    const safeText = text && text.length <= MAX_EVIDENCE_CHARS ? text : undefined;
    this.complete(entry, safeText);
  }

  wait(itemId: string, waitMs = TRANSCRIPT_WAIT_MS): Promise<string | undefined> {
    const entry = this.track(itemId);
    if (entry.complete) return Promise.resolve(entry.text);
    if (entry.pending) return entry.pending.promise;
    let resolve = (_text?: string) => {};
    const promise = new Promise<string | undefined>(done => { resolve = done; });
    const timer = setTimeout(() => {
      if (entry.pending?.promise !== promise) return;
      entry.pending = undefined;
      resolve();
    }, waitMs);
    entry.pending = { timer, promise, resolve };
    return promise;
  }

  drop(itemId: string): void {
    const entry = this.entries.get(itemId);
    if (entry) this.complete(entry);
    this.entries.delete(itemId);
  }

  clear(): void {
    for (const itemId of this.entries.keys()) this.drop(itemId);
  }

  private complete(entry: Evidence, text?: string): void {
    entry.complete = true;
    entry.text = text;
    if (!entry.pending) return;
    clearTimeout(entry.pending.timer);
    entry.pending.resolve(text);
    entry.pending = undefined;
  }
}
