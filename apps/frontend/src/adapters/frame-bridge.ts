import type { OfficePerformanceSample } from './performance-timing.js';

export type OfficeFrameMessage =
  | { readonly type: 'dsh-office:todo-prepare-ready' }
  | { readonly type: 'dsh-office:todo-prepare-received'; readonly value: { readonly requestId: string } }
  | { readonly type: 'dsh-office:open-todo-email'; readonly value: { readonly id: string; readonly parentId: string } }
  | { readonly type: 'dsh-office:open-todo-message'; readonly value: { readonly requestId: string; readonly sessionId: string; readonly sequence: number } }
  | { readonly type: 'dsh-office:cancel-todo-message'; readonly value: { readonly requestId: string; readonly sessionId: string; readonly sequence: number } }
  | { readonly type: 'dsh-office:prepare-todo-chat'; readonly value: { readonly requestId: string; readonly sessionId: string } }
  | { readonly type: 'dsh-office:commit-todo-chat'; readonly value: { readonly requestId: string; readonly sessionId: string; readonly prompt: string; readonly propertyId?: string } }
  | { readonly type: 'dsh-office:open-todo-chat'; readonly value: { readonly requestId: string; readonly sessionId: string } }
  | { readonly type: 'dsh-office:abandon-todo-chat'; readonly value: { readonly requestId: string; readonly sessionId: string } }
  | { readonly type: 'dsh-office:todo-invalidated' }
  | { readonly type: 'dsh-office:signout-ready' }
  | { readonly type: 'dsh-office:panel-ready' }
  | { readonly type: 'dsh-office:back-state'; readonly available: boolean }
  | { readonly type: 'dsh-office:section'; readonly value: string; readonly destination?: string }
  | { readonly type: 'dsh-office:destination'; readonly value: string; readonly destination: string }
  | { readonly type: 'dsh-office:new-task'; readonly value: string }
  | { readonly type: 'dsh-office:signed-out'; readonly value: string }
  | { readonly type: 'dsh-office:profile-changed' | 'dsh-office:appearance-changed'; readonly value: string }
  | { readonly type: 'dsh-office:performance'; readonly value: OfficePerformanceSample }
  | { readonly type: 'dsh-office:link-private-chat'; readonly value: { readonly propertyId: string; readonly instructionId?: string; readonly requestId: string } };

export type OfficeParentMessage =
  | { readonly type: 'dsh-office:todo-prepare-request'; readonly taskId: string; readonly requestId: string }
  | { readonly type: 'dsh-office:todo-invalidated' }
  | { readonly type: 'dsh-office:panel-activity'; readonly active: boolean }
  | { readonly type: 'dsh-office:refresh-profile' }
  | { readonly type: 'dsh-office:back-support' | 'dsh-office:back' }
  | { readonly type: 'dsh-office:signout-ping' }
  | { readonly type: 'dsh-office:request-signout' };

/** Parse only the closed parent-to-account protocol after binding source and origin. */
export function trustedOfficeParentMessage(
  event: MessageEvent<unknown>,
  options: { readonly source: Window; readonly origin: string },
): OfficeParentMessage | undefined {
  if (event.source !== options.source || event.origin !== options.origin) return undefined;
  if (typeof event.data !== 'object' || event.data === null || Array.isArray(event.data)) return undefined;
  const data = event.data as { readonly type?: unknown; readonly active?: unknown };
  if (data.type === 'dsh-office:todo-prepare-request') {
    const value = event.data as { readonly taskId?: unknown; readonly requestId?: unknown };
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
    return typeof value.taskId === 'string' && uuid.test(value.taskId) && typeof value.requestId === 'string' && uuid.test(value.requestId)
      ? { type: data.type, taskId: value.taskId, requestId: value.requestId } : undefined;
  }
  if (data.type === 'dsh-office:panel-activity') {
    return typeof data.active === 'boolean' ? { type: data.type, active: data.active } : undefined;
  }
  if (data.type === 'dsh-office:todo-invalidated'
    || data.type === 'dsh-office:refresh-profile'
    || data.type === 'dsh-office:signout-ping'
    || data.type === 'dsh-office:request-signout'
    || data.type === 'dsh-office:back-support'
    || data.type === 'dsh-office:back') return { type: data.type };
  return undefined;
}

export function createOfficeFrameBridge(options: {
  readonly target: Window;
  readonly targetOrigin: string;
  readonly events?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  readonly timeoutMs?: number;
}) {
  const origin = new URL(options.targetOrigin).origin;
  const events = options.events ?? window;
  return {
    post(message: OfficeFrameMessage) { options.target.postMessage(message, origin); },
    waitForSignedOutAck(nonce: string, signal?: AbortSignal): Promise<boolean> {
      return new Promise(resolve => {
        let settled = false;
        const finish = (value: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          events.removeEventListener('message', receive);
          signal?.removeEventListener('abort', abort);
          resolve(value);
        };
        const receive = (event: MessageEvent) => {
          if (event.source !== options.target || event.origin !== origin) return;
          const data = event.data as { type?: unknown; value?: unknown } | null;
          if (data?.type === 'dsh-office:signed-out-ack' && data.value === nonce) finish(true);
        };
        const abort = () => { finish(false); };
        const timer = setTimeout(() => { finish(false); }, options.timeoutMs ?? 750);
        events.addEventListener('message', receive);
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    },
  };
}
