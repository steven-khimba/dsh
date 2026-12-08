import type { OfficeClient } from './office-client.js';
import { createAuditClient, type AuditCursor, type AuditPage, type AuditSearchFilters } from './audit-client.js';
import { parseAgencyEmailAddress, type AgencyEmailAddress } from './agency-email-address.js';

import { parseOrganisationUsage, type OrganisationUsage, type UsagePeriod } from './usage-client.js';

export type { AgencyEmailAddress } from './agency-email-address.js';
export type { OrganisationUsage, UsagePeriod } from './usage-client.js';

export type Appearance = 'system' | 'light' | 'dark';
export type ConnectionProvider = 'google' | 'microsoft';
export type ConnectionStatus = 'connected' | 'needs_auth' | 'disconnected';
export type ConnectionCapability = 'mail' | 'calendar' | 'calendar-write' | 'calendar-shared-write' | 'files' | 'sharepoint';

export interface OfficeConnection {
  readonly provider: ConnectionProvider;
  readonly email: string;
  readonly scopes: readonly string[];
  readonly status: ConnectionStatus;
}

export interface WorkspaceConversation {
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
}

export interface WorkspaceSettingsData {
  readonly conversations: readonly WorkspaceConversation[];
  readonly historyAvailable: boolean;
}

export interface OfficeMember {
  readonly id: string;
  readonly email: string;
  readonly name?: string;
  readonly role: 'owner' | 'admin' | 'member';
  readonly status: 'active' | 'inactive';
}

export interface BrochureStyle {
  readonly name: string;
  readonly colour: string;
  readonly priceColour?: string;
  readonly textColour?: string;
  readonly logo: string | null;
}

export interface VersionedBrochureStyle {
  readonly revision: number;
  readonly style: BrochureStyle;
}

export interface SettingsClient {
  loadConnections(): Promise<readonly OfficeConnection[]>;
  loadWorkspace(): Promise<WorkspaceSettingsData>;
  changeOrganisation(organisationId: string): Promise<void>;
  saveAppearance(appearance: Appearance): Promise<Appearance>;
  beginConnection(provider: ConnectionProvider, capabilities: readonly ConnectionCapability[]): Promise<string>;
  disconnect(provider: ConnectionProvider): Promise<string>;
  stopWorkspace(): Promise<void>;
  deleteConversation(id: string): Promise<void>;
  deleteWorkspace(): Promise<void>;
  listMembers(expectedOrganisationId: string): Promise<readonly OfficeMember[]>;
  createInvitation(email: string, role: 'admin' | 'member'): Promise<{ readonly url: string; readonly expiresInDays: number }>;
  removeMember(id: string): Promise<void>;
  saveOfficeLogo(file: File): Promise<string>;
  removeOfficeLogo(): Promise<void>;
  setVoiceEnabled(enabled: boolean): Promise<boolean>;
  loadEmailAddresses(expectedOrganisationId: string): Promise<readonly AgencyEmailAddress[]>;
  saveEmailAddresses(expectedOrganisationId: string, addresses: readonly AgencyEmailAddress[]): Promise<readonly AgencyEmailAddress[]>;
  loadBrochureStyle(): Promise<VersionedBrochureStyle>;
  saveBrochureStyle(value: VersionedBrochureStyle): Promise<VersionedBrochureStyle>;
  loadUsage(expectedOrganisationId: string, period: UsagePeriod): Promise<OrganisationUsage>;
  searchAudit(filters: AuditSearchFilters, before?: AuditCursor, signal?: AbortSignal): Promise<AuditPage>;
}

type UnknownRecord = Record<string, unknown>;

const record = (value: unknown): UnknownRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : undefined;

function json(method: 'POST' | 'PUT', body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function requiredString(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(message);
  return value;
}

function ok(value: unknown): void {
  if (record(value)?.['ok'] !== true) throw new Error('The settings response was not valid.');
}

function parseConnection(value: unknown): OfficeConnection {
  const item = record(value);
  if (!item || (item['provider'] !== 'google' && item['provider'] !== 'microsoft')
    || typeof item['email'] !== 'string' || !Array.isArray(item['scopes'])
    || !item['scopes'].every(scope => typeof scope === 'string')
    || !['connected', 'needs_auth', 'disconnected'].includes(String(item['status']))) {
    throw new Error('The connections response was not valid.');
  }
  return { provider: item['provider'], email: item['email'], scopes: item['scopes'], status: item['status'] as ConnectionStatus };
}

function parseWorkspace(value: unknown): WorkspaceSettingsData {
  const conversations = record(value)?.['conversations'];
  if (!Array.isArray(conversations)) throw new Error('Saved conversations could not be loaded.');
  return {
    historyAvailable: true,
    conversations: conversations.map(value => {
      const conversation = record(value);
      const header = record(conversation?.['header']);
      if (!header || typeof header['id'] !== 'string' || typeof header['createdAt'] !== 'number' || !Number.isFinite(header['createdAt'])) {
        throw new Error('The conversation history response was not valid.');
      }
      return {
        id: header['id'],
        title: typeof conversation?.['title'] === 'string' && conversation['title'].length > 0 ? conversation['title'] : 'Untitled task',
        createdAt: header['createdAt'],
      };
    }),
  };
}

function parseMember(value: unknown): OfficeMember {
  const member = record(value);
  if (!member || typeof member['id'] !== 'string' || typeof member['email'] !== 'string'
    || !['owner', 'admin', 'member'].includes(String(member['role']))
    || !['active', 'inactive'].includes(String(member['status']))) throw new Error('The members response was not valid.');
  return {
    id: member['id'], email: member['email'], role: member['role'] as OfficeMember['role'], status: member['status'] as OfficeMember['status'],
    ...(typeof member['name'] === 'string' ? { name: member['name'] } : {}),
  };
}

function parseStyle(value: unknown): VersionedBrochureStyle {
  const response = record(value);
  const style = record(response?.['style']);
  if (!response || !Number.isInteger(response['revision']) || Number(response['revision']) < 0 || !style
    || typeof style['name'] !== 'string' || typeof style['colour'] !== 'string'
    || !(style['logo'] === null || typeof style['logo'] === 'string')) throw new Error('The brochure style response was not valid.');
  return {
    revision: Number(response['revision']),
    style: {
      name: style['name'], colour: style['colour'], logo: style['logo'],
      ...(typeof style['priceColour'] === 'string' ? { priceColour: style['priceColour'] } : {}),
      ...(typeof style['textColour'] === 'string' ? { textColour: style['textColour'] } : {}),
    },
  };
}

function parseEmailAddresses(value: unknown, expectedOrganisationId: string): readonly AgencyEmailAddress[] {
  const response = record(value);
  if (response?.['organisationId'] !== expectedOrganisationId || !Array.isArray(response['addresses'])) {
    throw new Error('The email address settings belong to a different organisation.');
  }
  return response['addresses'].map(value => parseAgencyEmailAddress(value, 'settings'));
}

export function createSettingsClient(client: OfficeClient): SettingsClient {
  const audit = createAuditClient(client);
  return {
    async loadConnections() {
      const response = record(await client.request<unknown>('/connections'));
      if (!response || !Array.isArray(response['connections'])) throw new Error('The connections response was not valid.');
      return response['connections'].map(parseConnection);
    },
    async loadWorkspace() { return parseWorkspace(await client.request<unknown>('/api/workspace')); },
    async changeOrganisation(organisationId) {
      ok(await client.request<unknown>('/api/organisation', json('POST', { organisationId })));
      client.cancelPending();
    },
    async saveAppearance(appearance) {
      const response = record(await client.request<unknown>('/api/preferences/theme', json('POST', { appearance })));
      const theme = record(response?.['theme']);
      if (!theme || !['system', 'light', 'dark'].includes(String(theme['appearance']))) throw new Error('The appearance response was not valid.');
      return theme['appearance'] as Appearance;
    },
    async beginConnection(provider, capabilities) {
      const response = record(await client.request<unknown>(`/connections/${provider}/connect`, json('POST', { capabilities })));
      return requiredString(response?.['url'], 'The connection response was not valid.');
    },
    async disconnect(provider) {
      const response = record(await client.request<unknown>(`/connections/${provider}/disconnect`, json('POST', {})));
      if (response?.['ok'] !== true) throw new Error('The disconnection response was not valid.');
      return typeof response['providerRevocation'] === 'string' ? response['providerRevocation'] : 'Account disconnected.';
    },
    async stopWorkspace() { ok(await client.request<unknown>('/api/workspace/stop', json('POST', {}))); },
    async deleteConversation(id) { ok(await client.request<unknown>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })); },
    async deleteWorkspace() { ok(await client.request<unknown>('/api/workspace', { method: 'DELETE' })); },
    async listMembers(expectedOrganisationId) {
      const response = record(await client.request<unknown>('/api/members'));
      if (response?.['organisationId'] !== expectedOrganisationId || !Array.isArray(response['members'])) throw new Error('The members response belongs to a different organisation.');
      return response['members'].map(parseMember);
    },
    async createInvitation(email, role) {
      const response = record(await client.request<unknown>('/api/invitations', json('POST', { email, role })));
      const url = requiredString(response?.['url'], 'The invitation response was not valid.');
      if (!Number.isInteger(response?.['expiresInDays'])) throw new Error('The invitation response was not valid.');
      return { url, expiresInDays: Number(response?.['expiresInDays']) };
    },
    async removeMember(id) { ok(await client.request<unknown>(`/api/members/${encodeURIComponent(id)}`, { method: 'DELETE' })); },
    async saveOfficeLogo(file) {
      const response = record(await client.request<unknown>('/api/office-logo', { method: 'PUT', headers: { 'content-type': file.type }, body: file }));
      return requiredString(response?.['officeLogoURL'], 'The office logo response was not valid.');
    },
    async removeOfficeLogo() {
      const response = record(await client.request<unknown>('/api/office-logo', { method: 'DELETE' }));
      if (response?.['officeLogoURL'] !== null) throw new Error('The office logo response was not valid.');
    },
    async setVoiceEnabled(enabled) {
      const response = record(await client.request<unknown>('/api/estate-agents/voice-status', json('PUT', { enabled })));
      if (typeof response?.['enabled'] !== 'boolean') throw new Error('The voice settings response was not valid.');
      return response['enabled'];
    },
    async loadEmailAddresses(expectedOrganisationId) {
      return parseEmailAddresses(await client.request<unknown>('/api/agency-email-addresses'), expectedOrganisationId);
    },
    async saveEmailAddresses(expectedOrganisationId, addresses) {
      return parseEmailAddresses(await client.request<unknown>('/api/agency-email-addresses', json('PUT', { addresses })), expectedOrganisationId);
    },
    async loadBrochureStyle() { return parseStyle(await client.request<unknown>('/api/crm/brochure-style')); },
    async loadUsage(expectedOrganisationId, period) {
      const query = period === 'month' ? '' : `?period=${period}`;
      return parseOrganisationUsage(await client.request<unknown>(`/api/usage${query}`), expectedOrganisationId);
    },
    async saveBrochureStyle(value) { return parseStyle(await client.request<unknown>('/api/crm/brochure-style', json('PUT', value))); },
    async searchAudit(filters, before, signal) { return audit.search(filters, before, signal); },
  };
}

export async function brochureLogoData(file: File): Promise<string> {
  if (file.size > 144_000 || !['image/png', 'image/jpeg'].includes(file.type)) throw new Error('Choose a PNG or JPEG logo up to 144 KB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${file.type};base64,${btoa(binary)}`;
}

export function openConnection(url: string): void {
  const destination = new URL(url, location.origin);
  if (!['https:', 'http:'].includes(destination.protocol)) throw new Error('The connection destination was not valid.');
  location.assign(destination.href);
}

export function connectionCallback(provider: ConnectionProvider): string {
  const path = `/connections/${provider}/callback`;
  return typeof location === 'undefined' ? path : new URL(path, location.origin).href;
}
