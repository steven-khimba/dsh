import type { OfficeClient } from './office-client.js';

export type WebsiteRequestKind = 'enquiry' | 'valuation_request' | 'viewing_request';
export type WebsiteAssignees = Readonly<Record<WebsiteRequestKind, string | null>>;
export interface WebsiteRouting { readonly siteId: string; readonly revision: number; readonly assignees: WebsiteAssignees }

function parse(value: unknown): WebsiteRouting {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid website routing response.');
  const result = (value as Record<string, unknown>)['result'];
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid website routing response.');
  const item = result as Record<string, unknown>;
  const assignees = item['assignees'];
  if (typeof item['siteId'] !== 'string' || !Number.isInteger(item['revision']) || Number(item['revision']) < 0
    || !assignees || typeof assignees !== 'object' || Array.isArray(assignees)) throw new Error('Invalid website routing response.');
  const values = assignees as Record<string, unknown>;
  const read = (kind: WebsiteRequestKind): string | null => {
    const value = values[kind];
    if (value !== null && (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value))) throw new Error('Invalid website routing assignee.');
    return value;
  };
  return { siteId: item['siteId'], revision: Number(item['revision']), assignees: {
    enquiry: read('enquiry'), valuation_request: read('valuation_request'), viewing_request: read('viewing_request'),
  } };
}

export async function loadWebsiteRouting(client: OfficeClient): Promise<WebsiteRouting> {
  return parse(await client.request<unknown>('/api/crm/website-routing'));
}

export async function saveWebsiteRouting(client: OfficeClient, state: WebsiteRouting, assignees: WebsiteAssignees, idempotencyKey: string): Promise<WebsiteRouting> {
  return parse(await client.request<unknown>('/api/crm/website-routing', { method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true, input: { siteId: state.siteId, expectedRevision: state.revision, assignees }, idempotencyKey }) }));
}
