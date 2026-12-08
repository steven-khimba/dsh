import type { ModelStreamDiagnostic } from './model.js';
import type { ModelRequestTerminal } from './model-usage.js';
import type { TraceArchive } from './trace-archive.js';

export interface ModelTerminalContext {
  readonly effective: unknown;
  readonly sessionRef: string | undefined;
  readonly diagnosticId: string;
  readonly trace: TraceArchive | undefined;
  readonly claimedSessionId: string;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly observed: { hostedToolSummary?: Extract<ModelStreamDiagnostic, { type: 'hosted_tool_summary' }>; citations?: number };
  readonly onTerminal?: (event: ModelRequestTerminal, extra: Record<string, unknown>) => void;
}

/** Build the once-only terminal logger for one model request. */
export function createModelTerminalLogger(context: ModelTerminalContext) {
  let logged = false;
  return (event: ModelRequestTerminal, extra: Record<string, unknown> = {}): void => {
    if (logged) return;
    logged = true;
    context.onTerminal?.(event, extra);
    const status = event === 'model_request_completed' ? 'completed' : event === 'model_request_cancelled' ? 'cancelled' : event === 'model_request_transport_finished' ? 'interrupted' : 'failed';
    if (context.trace) context.waitUntil(context.trace.completeRequest(context.claimedSessionId, context.diagnosticId, { status, detail: { event, ...extra } }).catch(() => console.warn(JSON.stringify({ event: 'trace_terminal_save_failed', diagnosticId: context.diagnosticId }))));
    const entry = { event, diagnosticId: context.diagnosticId, sessionRef: context.sessionRef, effective: context.effective, hostedToolSummary: context.observed.hostedToolSummary, citations: context.observed.citations, ...extra };
    if (event === 'model_request_completed' || event === 'model_request_transport_finished') console.log(JSON.stringify(entry)); else console.warn(JSON.stringify(entry));
  };
}
