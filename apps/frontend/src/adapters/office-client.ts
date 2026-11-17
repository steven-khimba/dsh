import { officeRouteLabel, officeTimingNow, recordOfficePerformance, type OfficePerformanceOutcome } from './performance-timing.js';

export class OfficeRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly current?: unknown, readonly details?: unknown) {
    super(message);
    this.name = 'OfficeRequestError';
  }
}

export interface OfficeClient {
  request<T>(path: string, init?: RequestInit): Promise<T>;
  cancelPending(): void;
  dispose(): void;
}

// These handlers authenticate the account independently of the selected agency.
// Keep this list aligned with the gateway's explicit organisation-context exemptions.
const accountEndpoints = new Set(['/api/me', '/api/organisation', '/api/preferences/theme', '/auth/logout']);

export function createOfficeClient(options: {
  readonly fetchImpl?: typeof fetch;
  readonly organisationId?: string;
  readonly onUnauthorized?: () => void;
  /** Native /office-drafts predates the gateway's organisation response header. */
  readonly validateOrganisationResponse?: boolean;
} = {}): OfficeClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const active = new Set<AbortController>();
  const organisationId = options.organisationId;
  let generation = 0;
  let disposed = false;
  const abortActive = () => {
    generation += 1;
    for (const request of active) request.abort('office-context-changed');
    active.clear();
  };
  return {
    async request<T>(path: string, init: RequestInit = {}): Promise<T> {
      if (disposed) throw new OfficeRequestError('The account client has been closed.', 0, 'client_closed');
      if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || Array.from(path).some(character => character.charCodeAt(0) <= 32)) throw new OfficeRequestError('Office requests must use an account-relative path.', 0, 'invalid_path');
      const requestGeneration = generation;
      const requestOrganisation = organisationId;
      const scoped = !accountEndpoints.has(path.split('?')[0] ?? path);
      const controller = new AbortController();
      const externalSignal = init.signal;
      const externalAbort = () => { controller.abort(externalSignal?.reason); };
      if (externalSignal?.aborted) controller.abort(externalSignal.reason);
      else externalSignal?.addEventListener('abort', externalAbort, { once: true });
      active.add(controller);
      const headers = new Headers(init.headers);
      const timingStartedAt = officeTimingNow();
      const timingMethod = (init.method ?? 'GET').toUpperCase();
      let timingOutcome: OfficePerformanceOutcome = 'failure';
      let timingStatus: number | undefined;
      headers.set('accept', 'application/json');
      if (scoped && requestOrganisation) headers.set('x-office-organisation', requestOrganisation);
      else headers.delete('x-office-organisation');
      try {
        const response = await fetchImpl(path, { ...init, credentials: 'same-origin', headers, signal: controller.signal });
        timingStatus = response.status;
        const body: unknown = await response.json().catch(() => ({}));
        if (requestGeneration !== generation || requestOrganisation !== organisationId) throw new OfficeRequestError('The organisation changed while this request was running.', 409, 'organisation_changed');
        controller.signal.throwIfAborted();
        if (!response.ok) {
          if (response.status === 401) options.onUnauthorized?.();
          const error = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
          const nested = (typeof error['error'] === 'object' && error['error'] !== null ? error['error'] : {}) as Record<string, unknown>;
          const message = typeof error['error'] === 'string' ? error['error'] : nested['message'];
          const code = error['code'] ?? nested['code'];
          throw new OfficeRequestError(typeof message === 'string' ? message : `The request failed (${String(response.status)}).`, response.status,
            typeof code === 'string' ? code : undefined,
            Object.hasOwn(error, 'current') ? error['current'] : nested['current'], error['details'] ?? nested['details']);
        }
        if (scoped && requestOrganisation && options.validateOrganisationResponse !== false && response.headers.get('x-office-organisation') !== requestOrganisation) throw new OfficeRequestError('The response belongs to a different organisation.', 409, 'organisation_changed');
        timingOutcome = 'success';
        return body as T;
      } finally {
        if (controller.signal.aborted) timingOutcome = 'aborted';
        recordOfficePerformance('request', timingStartedAt, {
          route: officeRouteLabel(path), method: timingMethod, outcome: timingOutcome,
          ...(timingStatus === undefined ? {} : { status: timingStatus }),
        });
        active.delete(controller);
        externalSignal?.removeEventListener('abort', externalAbort);
      }
    },
    cancelPending: abortActive,
    dispose() { if (!disposed) { disposed = true; abortActive(); } },
  };
}
