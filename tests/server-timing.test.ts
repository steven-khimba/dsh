import { describe, expect, it } from 'vitest';
import { safeCrmServerTiming } from '../apps/gateway/src/server-timing.js';

describe('CRM timing forwarding', () => {
  it('forwards only fixed numeric measurements and attempt counts', () => {
    expect(safeCrmServerTiming('crm_service_route;dur=12.34, crm_service_route_attempts;desc="2", crm_do_authorise;dur=3, crm_operation;dur=42, crm_total;dur=55'))
      .toBe('crm_service_route;dur=12.3, crm_service_route_attempts;desc="2", crm_do_authorise;dur=3.0, crm_operation;dur=42.0, crm_total;dur=55.0');
  });

  it('drops unknown, malformed, duplicated and oversized values', () => {
    expect(safeCrmServerTiming('private;desc="secret", crm_operation;dur=3;desc="secret", crm_operation;dur=4, crm_operation;dur=5, crm_do_authorise_attempts;desc="9"'))
      .toBe('crm_operation;dur=4.0');
    expect(safeCrmServerTiming('x'.repeat(2049))).toBe('');
  });
});
