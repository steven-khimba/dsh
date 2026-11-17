export type OfficePerformanceOutcome = 'success' | 'failure' | 'aborted';

export interface OfficePerformanceDetail {
  readonly route?: string;
  readonly section?: string;
  readonly method?: string;
  readonly outcome?: OfficePerformanceOutcome;
  readonly status?: number;
  readonly preloaded?: boolean;
}

export interface OfficePerformanceSample extends OfficePerformanceDetail {
  readonly name: string;
  readonly durationMs: number;
  readonly recordedAt: number;
}

declare global {
  interface Window {
    /** Volatile diagnostics for the current document. Never persisted or sent automatically. */
    readonly __DSH_PERFORMANCE__?: readonly OfficePerformanceSample[];
  }
}

const samples: OfficePerformanceSample[] = [];
const maximumSamples = 200;
const diagnosticQueryKeys = new Set(['archived', 'cursor', 'limit', 'query', 'section']);
const diagnosticRoutes: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /^\/api\/me$/u, label: '/api/me' },
  { pattern: /^\/api\/today$/u, label: '/api/today' },
  { pattern: /^\/api\/organisation$/u, label: '/api/organisation' },
  { pattern: /^\/api\/workspace(?:\/(?:launch|stop|upload))?$/u, label: '/api/workspace' },
  { pattern: /^\/api\/crm\/properties(?:\/.*)?$/u, label: '/api/crm/properties' },
  { pattern: /^\/api\/crm\/(?:people|relationships|operations)(?:\/.*)?$/u, label: '/api/crm/people' },
  { pattern: /^\/api\/estate-agents(?:\/.*)?$/u, label: '/api/estate-agents' },
  { pattern: /^\/api\/calendar(?:\/.*)?$/u, label: '/api/calendar' },
  { pattern: /^\/api\/calendar-mock\/initial$/u, label: '/api/calendar-mock/initial' },
  { pattern: /^\/api\/todo\/tasks\/due-summary$/u, label: '/api/todo/tasks/due-summary' },
  { pattern: /^\/api\/website-pages(?:\/.*)?$/u, label: '/api/website-pages' },
  { pattern: /^\/api\/(?:members|invitations)(?:\/.*)?$/u, label: '/api/membership' },
  { pattern: /^\/api\/(?:agency-email-addresses|office-logo|preferences)(?:\/.*)?$/u, label: '/api/settings' },
  { pattern: /^\/api\/(?:document-previews|files|conversations)(?:\/.*)?$/u, label: '/api/documents' },
  { pattern: /^\/connections(?:\/.*)?$/u, label: '/connections' },
  { pattern: /^\/auth\/logout$/u, label: '/auth/logout' },
];

export function isOfficePerformanceSample(value: unknown): value is OfficePerformanceSample {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const sample = value as Record<string, unknown>;
  return typeof sample['name'] === 'string' && sample['name'].length <= 40
    && typeof sample['durationMs'] === 'number' && Number.isFinite(sample['durationMs']) && sample['durationMs'] >= 0
    && typeof sample['recordedAt'] === 'number' && Number.isFinite(sample['recordedAt']);
}

/** Remove record identities and query values before exposing a request label to diagnostics. */
export function officeRouteLabel(path: string): string {
  try {
    const url = new URL(path, 'https://office.invalid');
    const label = diagnosticRoutes.find(candidate => candidate.pattern.test(url.pathname))?.label
      ?? (url.pathname.startsWith('/api/') ? '/api/other' : '/other');
    const keys = [...new Set(url.searchParams.keys())].filter(key => diagnosticQueryKeys.has(key)).sort();
    return label + (keys.length ? `?${keys.join('&')}` : '');
  } catch {
    return '/invalid';
  }
}

export function officeTimingNow(): number {
  try { return typeof performance === 'undefined' ? 0 : performance.now(); }
  catch { return 0; }
}

export function recordOfficePerformance(name: string, startedAt: number, detail: OfficePerformanceDetail = {}): OfficePerformanceSample {
  const finishedAt = officeTimingNow();
  const sample: OfficePerformanceSample = Object.freeze({
    name,
    durationMs: Math.round(Math.max(0, finishedAt - startedAt) * 10) / 10,
    recordedAt: Date.now(),
    ...detail,
  });
  try {
    samples.push(sample);
    if (samples.length > maximumSamples) samples.splice(0, samples.length - maximumSamples);
    if (typeof window !== 'undefined') {
      Object.defineProperty(window, '__DSH_PERFORMANCE__', {
        configurable: true,
        value: Object.freeze([...samples]),
      });
      window.dispatchEvent(new CustomEvent<OfficePerformanceSample>('dsh-office:performance', { detail: sample }));
    }
    if (typeof performance !== 'undefined' && typeof performance.measure === 'function') {
      const suffix = detail.route ?? detail.section;
      const measureName = `dsh:${name}${suffix ? `:${suffix}` : ''}`;
      performance.clearMeasures(measureName);
      performance.measure(measureName, { start: startedAt, end: finishedAt, detail: sample });
    }
  } catch {
    // Diagnostics must never affect the user flow on restricted or partially implemented browsers.
  }
  return sample;
}
