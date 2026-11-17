type TimingOperation<T> = () => T | Promise<T>;

const crmDurationNames = new Set(['crm_service_route', 'crm_do_authorise', 'crm_operation', 'crm_total']);
const crmAttemptNames = new Set(['crm_service_route_attempts', 'crm_do_authorise_attempts']);

/** Only forward fixed, numeric CRM metrics, never arbitrary upstream header text. */
export function safeCrmServerTiming(header: string | null): string {
  if (!header || header.length > 2048) return '';
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const part of header.split(',')) {
    const duration = /^\s*([a-z_]+);dur=(\d{1,8}(?:\.\d{1,3})?)\s*$/u.exec(part);
    const attempt = /^\s*([a-z_]+);desc="(\d{1,2})"\s*$/u.exec(part);
    const name = duration?.[1] ?? attempt?.[1];
    if (!name || seen.has(name)) continue;
    if (duration && crmDurationNames.has(name)) {
      entries.push(`${name};dur=${Number(duration[2]).toFixed(1)}`);
    } else if (attempt && crmAttemptNames.has(name) && Number(attempt[2]) <= 8) {
      entries.push(`${name};desc="${Number(attempt[2])}"`);
    } else continue;
    seen.add(name);
  }
  return entries.join(', ');
}

/** Collect coarse, privacy-safe request stages for the browser's Server-Timing API. */
export class ServerTiming {
  private readonly startedAt = performance.now();
  private readonly entries: Array<{ name: string; duration?: number; description?: string }> = [];

  async measure<T>(name: string, operation: TimingOperation<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      return await operation();
    } finally {
      this.entries.push({ name, duration: Math.max(0, performance.now() - startedAt) });
    }
  }

  describe(name: string, description: string): void {
    this.entries.push({ name, description });
  }

  header(): string {
    const entries = [...this.entries, { name: 'total', duration: Math.max(0, performance.now() - this.startedAt) }];
    return entries.map(({ name, duration, description }) => [name,
      duration === undefined ? '' : `;dur=${duration.toFixed(1)}`,
      description === undefined ? '' : `;desc="${description.replaceAll('"', '')}"`,
    ].join('')).join(', ');
  }
}
