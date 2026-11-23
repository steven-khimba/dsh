import { describe, expect, it, vi } from 'vitest';
import { searchCroEircode } from '../apps/gateway/src/eircode-cro.js';

const resourceId = '3fef41bc-b8f4-4b10-8434-ce51c29b1bba';
const fields = ['company_num', 'company_address_1', 'company_address_2', 'company_address_3', 'company_address_4', 'eircode'];

const officialRows = [
  {
    company_num: 567484, company_address_1: 'ORIEL', company_address_2: 'SALLINS ROAD',
    company_address_3: 'NAAS CO. KILDARE', company_address_4: 'NAAS,KILDARE', eircode: 'W91Y04D',
  },
  {
    company_num: 784349, company_address_1: 'ORIEL, SALLINS ROAD', company_address_2: null,
    company_address_3: null, company_address_4: 'NAAS,KILDARE', eircode: 'W91Y04D',
  },
  {
    company_num: 789420, company_address_1: 'ORIEL', company_address_2: '1 CHERRYGROVE',
    company_address_3: 'SALLINS ROAD', company_address_4: 'NAAS,KILDARE', eircode: 'W91 Y04D',
  },
];

function response(records: unknown[], overrides: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({
    success: true,
    result: { resource_id: resourceId, total: records.length, total_was_estimated: false, records, ...overrides },
  }), { headers: { 'content-type': 'application/json' } });
}

describe('CRO Eircode lookup', () => {
  it('requests only exact Eircode variants and public reference/address fields', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.origin + url.pathname).toBe('https://opendata.cro.ie/api/3/action/datastore_search');
      expect(url.searchParams.get('resource_id')).toBe(resourceId);
      const { eircode: variants } = JSON.parse(url.searchParams.get('filters')!) as { eircode: string[] };
      expect(variants).toHaveLength(16);
      expect(new Set(variants).size).toBe(16);
      expect(variants).toEqual(expect.arrayContaining(['W91 Y04D', 'w91y04d', 'W91y04D', 'w91 Y04d']));
      expect(variants.every(value => value.replace(' ', '').toUpperCase() === 'W91Y04D')).toBe(true);
      expect(url.searchParams.get('fields')?.split(',')).toEqual(fields);
      expect(url.searchParams.get('limit')).toBe('100');
      expect(url.searchParams.get('sort')).toBe('company_num asc');
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return response(officialRows);
    });

    const result = await searchCroEircode('W91Y04D', new AbortController().signal, fetcher);

    expect(result).toMatchObject({
      outcome: 'matched',
      address: 'ORIEL, 1 CHERRYGROVE, SALLINS ROAD, NAAS, KILDARE',
      companyNumbers: [567484, 784349, 789420],
    });
    expect(result.outcome === 'matched' && result.sourceUrl).toContain('https://opendata.cro.ie/');
    expect(result.outcome === 'matched' && result.version).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('produces the same fingerprint when CRO returns the rows in another order', async () => {
    const first = await searchCroEircode('W91Y04D', new AbortController().signal, async () => response(officialRows));
    const second = await searchCroEircode('W91Y04D', new AbortController().signal, async () => response([...officialRows].reverse()));
    expect(first.outcome).toBe('matched');
    expect(second.outcome).toBe('matched');
    expect(first.outcome === 'matched' && second.outcome === 'matched' && first.version).toBe(
      second.outcome === 'matched' && second.version,
    );
  });

  it('returns no_match for a complete empty page', async () => {
    await expect(searchCroEircode('W91Y04D', new AbortController().signal, async () => response([])))
      .resolves.toEqual({ outcome: 'no_match' });
  });

  it('does not choose between substantively conflicting exact addresses', async () => {
    const rows = [
      { ...officialRows[2], company_num: 1 },
      { ...officialRows[2], company_num: 2, company_address_2: '2 CHERRYGROVE' },
    ];
    await expect(searchCroEircode('W91Y04D', new AbortController().signal, async () => response(rows)))
      .resolves.toMatchObject({ outcome: 'ambiguous', candidates: [
        { company_number: 1, address: expect.stringContaining('1 CHERRYGROVE') },
        { company_number: 2, address: expect.stringContaining('2 CHERRYGROVE') },
      ] });
  });

  it('accepts mixed-case rows via the exact spaced and compact variants', async () => {
    const fetcher = vi.fn<typeof fetch>(async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(JSON.parse(url.searchParams.get('filters')!).eircode).toEqual(
        expect.arrayContaining(['F92e5f2', 'F92 e5f2']),
      );
      return response([{ ...officialRows[0], eircode: 'F92e5f2' }]);
    });
    await expect(searchCroEircode('F92E5F2', new AbortController().signal, fetcher))
      .resolves.toMatchObject({ outcome: 'matched' });
  });

  it.each(['matched', 'ambiguous', 'unavailable'] as const)(
    'returns %s based on the full set of pages', async outcome => {
      const records = Array.from({ length: 101 }, (_, index) => ({
        ...officialRows[0],
        company_num: index === 100 && outcome === 'unavailable' ? 100 : index + 1,
        company_address_2: index === 100 && outcome === 'ambiguous' ? 'A DIFFERENT ROAD' : 'SALLINS ROAD',
      }));
      const offsets: number[] = [];
      const fetcher = vi.fn<typeof fetch>(async input => {
        const url = new URL(input instanceof Request ? input.url : input);
        const offset = Number(url.searchParams.get('offset'));
        offsets.push(offset);
        return response(records.slice(offset, offset + 100), { total: records.length });
      });
      const result = await searchCroEircode('W91Y04D', new AbortController().signal, fetcher);
      expect(result.outcome).toBe(outcome);
      if (result.outcome === 'matched') expect(result.companyNumbers).toHaveLength(101);
      expect(offsets).toEqual([0, 100]);
    },
  );

  it('reports the lookup budget when CRO has too many records', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => response([], { total: 1601 }));
    await expect(searchCroEircode('W91Y04D', new AbortController().signal, fetcher))
      .resolves.toEqual({ outcome: 'too_many' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an incomplete page', response(officialRows, { total: officialRows.length + 1 })],
    ['an estimated total', response(officialRows, { total_was_estimated: true })],
    ['an unexpected Eircode', response([{ ...officialRows[0], eircode: 'W91Y04E' }])],
    ['an unexpected row field', response([{ ...officialRows[0], company_name: 'NOT REQUESTED' }])],
    ['a malformed company number', response([{ ...officialRows[0], company_num: '12x' }])],
    ['a failed CKAN request', new Response('{}', { status: 503 })],
  ])('returns unavailable for %s', async (_label, upstream) => {
    await expect(searchCroEircode('W91Y04D', new AbortController().signal, async () => upstream))
      .resolves.toEqual({ outcome: 'unavailable' });
  });

  it('rejects non-normalised input without making a request', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(searchCroEircode('W91 Y04D', new AbortController().signal, fetcher))
      .resolves.toEqual({ outcome: 'unavailable' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('propagates caller cancellation', async () => {
    const controller = new AbortController();
    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(searchCroEircode('W91Y04D', controller.signal, async () => response([])))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('bounds the upstream response body', async () => {
    const oversized = new Response('{}', { headers: { 'content-length': String(128 * 1024 + 1) } });
    await expect(searchCroEircode('W91Y04D', new AbortController().signal, async () => oversized))
      .resolves.toEqual({ outcome: 'unavailable' });
  });
});
