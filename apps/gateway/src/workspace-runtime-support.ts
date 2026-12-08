import { mergeProviderUsage, type TokenUsageSample } from './model-usage.js';
import type { ModelStreamDiagnostic } from './model.js';
import { boundedBody } from './security.js';
import type { TraceArchive } from './trace-archive.js';

export interface Artifact extends Record<string, SqlStorageValue> {
  id: string;
  filename: string;
  key: string;
  bytes: number;
  content_type: string;
  digest: string;
  status: string;
  kind: string;
  created_at: number;
  created_at_ms: number | null;
}

export type ArtifactHead = Artifact & { version: number };
export type SavedArtifact = Pick<ArtifactHead, 'id' | 'filename' | 'bytes' | 'digest' | 'version'> & { contentType: string };
export interface TodoRunFence { runtime: number; session: number }

export const WORKSPACE_SAVE_INCOMPLETE = 'Workspace save is incomplete. Retry this operation before leaving.';

export class WorkspaceSaveIncompleteError extends Error {
  constructor(options?: ErrorOptions) {
    super(WORKSPACE_SAVE_INCOMPLETE, options);
    this.name = 'WorkspaceSaveIncompleteError';
  }
}

export class WorkspaceUnavailableError extends Error {}
export class WorkspaceAccessRevokedError extends Error {}

const MAX_ANTHROPIC_SSE_FRAME_CHARS = 4 * 1024 * 1024;
export const WORKSPACE_INITIAL_READY_TIMEOUT_MS = 120_000;
export type WorkspaceReadyFailure = 'native_exit' | 'missing_launch_token' | 'auth_exchange_failed' | 'timeout' | 'upstream_refused';
type WorkspaceStartupMode = 'cold' | 'warm' | 'unknown';
type WorkspaceStartupPhase = 'preparation' | 'container' | 'native_ready';

export function sendWebSocketMessage(socket: WebSocket, value: unknown): void {
  if (typeof value === 'string' || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    socket.send(value);
    return;
  }
  socket.close(1003, 'Unsupported message payload');
}

export function byteStream(source: ReadableStream<unknown>): ReadableStream<Uint8Array> {
  // Fetch response bodies are byte streams. Cloudflare's declarations expose
  // them as unknown here, so preserve the platform contract without adding a
  // transforming stream to every proxied response.
  return source as ReadableStream<Uint8Array>;
}

export async function recoverWorkspaceTraceSessions(
  archive: Pick<TraceArchive, 'recoverInterruptedRequests'>, sessionIds: readonly string[],
): Promise<void> {
  let nextSession = 0;
  const worker = async () => {
    for (;;) {
      const index = nextSession++;
      if (index >= sessionIds.length) return;
      try { await archive.recoverInterruptedRequests(sessionIds[index]!); }
      catch { console.warn(JSON.stringify({ event: 'trace_recovery_pending' })); }
    }
  };
  // Overlap remote waits without launching an R2 request for every retained session.
  await Promise.all(Array.from({ length: Math.min(4, sessionIds.length) }, () => worker()));
}

export function isTurnEndEvent(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'type' in value && value.type === 'turn/end';
}

export class WorkspaceStartupTiming {
  private readonly startedAt = performance.now();
  private phaseStartedAt = this.startedAt;
  private phase: WorkspaceStartupPhase = 'preparation';
  private mode: WorkspaceStartupMode = 'unknown';
  private readonly durations: Record<WorkspaceStartupPhase, number> = {
    preparation: 0, container: 0, native_ready: 0,
  };

  setMode(mode: Exclude<WorkspaceStartupMode, 'unknown'>): void { this.mode = mode; }

  advance(phase: WorkspaceStartupPhase): void {
    const at = performance.now();
    this.durations[this.phase] += Math.max(0, at - this.phaseStartedAt);
    this.phase = phase;
    this.phaseStartedAt = at;
  }

  terminal(outcome: 'success' | 'failure', error?: unknown): Record<string, unknown> {
    const finishedAt = performance.now();
    this.durations[this.phase] += Math.max(0, finishedAt - this.phaseStartedAt);
    const preparationMs = Math.round(this.durations.preparation);
    const containerMs = Math.round(this.durations.container);
    const nativeReadyMs = Math.round(this.durations.native_ready);
    return {
      event: 'workspace_start_terminal', outcome, mode: this.mode,
      totalMs: preparationMs + containerMs + nativeReadyMs,
      preparationMs, containerMs, nativeReadyMs,
      ...(outcome === 'failure' ? { category: error instanceof Error ? error.name : 'Unknown' } : {}),
    };
  }
}

export async function classifyWorkspaceReadyFailure(response: Response): Promise<WorkspaceReadyFailure> {
  if (response.status === 408 || response.status === 504) return 'timeout';
  let body: string;
  try { body = new TextDecoder().decode(await boundedBody(response, 256)); }
  catch { return 'upstream_refused'; }
  if (/^Harness exited \(-?\d+\)$/u.test(body)) return 'native_exit';
  if (body === 'Native runtime did not provide a launch token') return 'missing_launch_token';
  if (body === 'Native authentication exchange failed') return 'auth_exchange_failed';
  return 'upstream_refused';
}

/** Observe a native Anthropic-compatible stream without changing provider bytes. */
export function observeAnthropicSse(
  source: ReadableStream<Uint8Array>,
  onDiagnostic: (diagnostic: Readonly<ModelStreamDiagnostic>) => void,
  onUsage?: (usage: TokenUsageSample) => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buffered = '';
  let stopped = false;
  let inspectable = true;
  let usage: TokenUsageSample | undefined;
  let scanOffset = 0;
  let previousLineEndStart: number | undefined;
  let previousLineEndEnd: number | undefined;
  const emit = (diagnostic: Readonly<ModelStreamDiagnostic>) => {
    try { onDiagnostic(diagnostic); } catch { /* diagnostics cannot break model output */ }
  };
  const inspect = (frame: string) => {
    const lines = frame.split(/\r\n|\n|\r/u);
    const data: string[] = [];
    let eventName: string | undefined;
    for (const line of lines) {
      if (line === 'data') data.push('');
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /u, ''));
      else if (line.startsWith('event:')) eventName = line.slice(6).trim();
    }
    if (!data.length) return;
    let payload: unknown;
    try { payload = JSON.parse(data.join('\n')); } catch { return; }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return;
    const message = (payload as Record<string, unknown>).message;
    const rawUsage = typeof message === 'object' && message !== null && !Array.isArray(message)
      ? (message as Record<string, unknown>).usage
      : (payload as Record<string, unknown>).usage;
    if (rawUsage !== undefined) {
      usage = mergeProviderUsage(usage, rawUsage);
      if (usage) { try { onUsage?.(usage); } catch { /* usage callbacks cannot break model output */ } }
    }
    if (!stopped && (eventName === 'message_stop' || (payload as Record<string, unknown>).type === 'message_stop')) {
      stopped = true;
      if (usage) emit({ type: 'usage_observed', usage });
      emit({ type: 'stream_completed' });
    }
  };
  const drain = (final = false) => {
    while (true) {
      let boundaryStart: number | undefined;
      let boundaryEnd: number | undefined;
      while (scanOffset < buffered.length) {
        const character = buffered[scanOffset];
        if (character !== '\r' && character !== '\n') {
          previousLineEndStart = undefined;
          previousLineEndEnd = undefined;
          scanOffset += 1;
          continue;
        }
        if (character === '\r' && scanOffset + 1 === buffered.length && !final) break;
        const lineEndStart = scanOffset;
        const lineEndEnd = character === '\r' && buffered[scanOffset + 1] === '\n' ? scanOffset + 2 : scanOffset + 1;
        if (previousLineEndEnd === lineEndStart) {
          boundaryStart = previousLineEndStart;
          boundaryEnd = lineEndEnd;
          break;
        }
        previousLineEndStart = lineEndStart;
        previousLineEndEnd = lineEndEnd;
        scanOffset = lineEndEnd;
      }
      if (boundaryStart === undefined || boundaryEnd === undefined) break;
      inspect(buffered.slice(0, boundaryStart));
      buffered = buffered.slice(boundaryEnd);
      scanOffset = 0;
      previousLineEndStart = undefined;
      previousLineEndEnd = undefined;
    }
    if (buffered.length > MAX_ANTHROPIC_SSE_FRAME_CHARS) {
      buffered = '';
      inspectable = false;
      scanOffset = 0;
      previousLineEndStart = undefined;
      previousLineEndEnd = undefined;
    }
  };
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (!inspectable) return;
      buffered += decoder.decode(chunk, { stream: true });
      drain();
    },
    flush() {
      if (inspectable) {
        buffered += decoder.decode();
        drain(true);
        if (buffered) inspect(buffered);
      }
      if (!stopped) {
        if (usage) emit({ type: 'usage_observed', usage });
        emit({ type: 'stream_incomplete', hostedToolsStarted: 0 });
      }
    },
  }));
}
