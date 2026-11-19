import type { OfficeClient } from './office-client.js';

const sha256 = /^[a-f0-9]{64}$/u;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;
const publicTeamIdentifier = /^public-team-[a-z0-9][a-z0-9-]{0,87}$/u;
const telephoneCharacters = /^\+?[0-9(). -]+$/u;

type JsonRecord = Record<string, unknown>;

export interface PublicWebsiteOffice {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  readonly telephone?: string | undefined;
  readonly email?: string | undefined;
  readonly openingHours?: { readonly week: readonly { readonly day: number; readonly open: string; readonly close: string }[]; readonly note?: string | undefined } | undefined;
}

export interface PublicWebsiteTeamMember {
  readonly id: string;
  readonly name: string;
  readonly title?: string | undefined;
  readonly officeId?: string | undefined;
  readonly telephone?: string | undefined;
  readonly email?: string | undefined;
}

export interface PublicWebsiteConfiguration {
  readonly name: string;
  readonly legalName?: string | undefined;
  readonly description?: string | undefined;
  readonly accent?: string | undefined;
  readonly offices: readonly PublicWebsiteOffice[];
  readonly team?: readonly PublicWebsiteTeamMember[] | undefined;
  readonly socialLinks?: readonly { readonly label: string; readonly url: string }[] | undefined;
}

export interface WebsiteConfigurationState {
  readonly siteId: string;
  readonly configuration: PublicWebsiteConfiguration | null;
  readonly configurationSha256: string | null;
  readonly publicOrigin: string | null;
  readonly editorAreas?: Readonly<{ pages: boolean; news: boolean }>;
}

const object = (value: unknown): JsonRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;

function optionalText(value: unknown, maximum: number, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum) {
    throw new Error(`The CRM returned an invalid ${name}.`);
  }
  return value;
}

function requiredText(value: unknown, maximum: number, name: string): string {
  const parsed = optionalText(value, maximum, name);
  if (parsed === undefined) throw new Error(`The CRM returned an invalid ${name}.`);
  return parsed;
}

function optionalTelephone(value: unknown): string | undefined {
  const telephone = optionalText(value, 100, 'public office telephone');
  if (telephone === undefined) return undefined;
  const digitCount = telephone.replace(/\D/gu, '').length;
  if (telephone !== telephone.trim() || !telephoneCharacters.test(telephone)
    || digitCount < 7 || digitCount > 15) {
    throw new Error('The CRM returned an invalid public office telephone.');
  }
  return telephone;
}

function optionalEmail(value: unknown, name: string): string | undefined {
  const email = optionalText(value, 320, name);
  if (email !== undefined && (!/^[^\s@]+@[^\s@]+$/u.test(email) || email !== email.trim())) {
    throw new Error(`The CRM returned an invalid ${name}.`);
  }
  return email;
}

function openingHours(value: unknown): PublicWebsiteOffice['openingHours'] {
  if (value === undefined) return undefined;
  const hours = object(value);
  if (!hours || !Array.isArray(hours['week']) || hours['week'].length > 7) throw new Error('The CRM returned invalid opening hours.');
  const week = hours['week'].map((raw): { day: number; open: string; close: string } => {
    const item = object(raw);
    if (!item || typeof item['day'] !== 'number' || !Number.isInteger(item['day']) || item['day'] < 0 || item['day'] > 6
      || typeof item['open'] !== 'string' || typeof item['close'] !== 'string'
      || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(item['open']) || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(item['close'])
      || item['open'] >= item['close']) throw new Error('The CRM returned invalid opening hours.');
    return { day: item['day'], open: item['open'], close: item['close'] };
  });
  if (new Set(week.map(item => item.day)).size !== week.length) throw new Error('The CRM returned duplicate opening days.');
  const note = optionalText(hours['note'], 500, 'opening hours note');
  return { week, ...(note === undefined ? {} : { note }) };
}

function parseConfiguration(value: unknown): PublicWebsiteConfiguration {
  const source = object(value);
  if (!source || !Array.isArray(source['offices']) || source['offices'].length < 1 || source['offices'].length > 20) {
    throw new Error('The CRM returned an invalid public website configuration.');
  }
  const offices = source['offices'].map((office): PublicWebsiteOffice => {
    const item = object(office);
    if (!item) throw new Error('The CRM returned an invalid public office.');
    const email = optionalEmail(item['email'], 'public office email');
    const telephone = optionalTelephone(item['telephone']);
    const hours = openingHours(item['openingHours']);
    return {
      id: requiredText(item['id'], 100, 'public office identifier'),
      name: requiredText(item['name'], 120, 'public office name'),
      address: requiredText(item['address'], 500, 'public office address'),
      ...(telephone === undefined ? {} : { telephone }),
      ...(email === undefined ? {} : { email }),
      ...(hours === undefined ? {} : { openingHours: hours }),
    };
  });
  if (new Set(offices.map(office => office.id)).size !== offices.length
    || offices.some(office => !identifier.test(office.id))) {
    throw new Error('The CRM returned duplicate or invalid public office identifiers.');
  }
  const rawTeam = source['team'];
  if (rawTeam !== undefined && (!Array.isArray(rawTeam) || rawTeam.length < 1 || rawTeam.length > 100)) {
    throw new Error('The CRM returned an invalid public team.');
  }
  const team = (rawTeam ?? []).map((member): PublicWebsiteTeamMember => {
    const item = object(member);
    if (!item) throw new Error('The CRM returned an invalid public team member.');
    const telephone = optionalTelephone(item['telephone']);
    const email = optionalEmail(item['email'], 'public team email');
    const title = optionalText(item['title'], 160, 'public team title');
    const officeId = optionalText(item['officeId'], 100, 'public team office identifier');
    return {
      id: requiredText(item['id'], 100, 'public team identifier'),
      name: requiredText(item['name'], 120, 'public team name'),
      ...(title === undefined ? {} : { title }),
      ...(officeId === undefined ? {} : { officeId }),
      ...(telephone === undefined ? {} : { telephone }),
      ...(email === undefined ? {} : { email }),
    };
  });
  const officeIds = new Set(offices.map(office => office.id));
  if (new Set(team.map(member => member.id)).size !== team.length
    || team.some(member => !publicTeamIdentifier.test(member.id)
      || member.officeId !== undefined && (!identifier.test(member.officeId) || !officeIds.has(member.officeId)))) {
    throw new Error('The CRM returned duplicate or invalid public team identifiers.');
  }
  const legalName = optionalText(source['legalName'], 200, 'public legal name');
  const description = optionalText(source['description'], 1_000, 'public description');
  const accent = optionalText(source['accent'], 7, 'public accent colour');
  const rawLinks = source['socialLinks'];
  if (rawLinks !== undefined && (!Array.isArray(rawLinks) || rawLinks.length > 10)) throw new Error('The CRM returned invalid social links.');
  const socialLinks = (rawLinks ?? []).map((raw: unknown) => {
    const link = object(raw);
    if (!link) throw new Error('The CRM returned an invalid social link.');
    const label = requiredText(link['label'], 80, 'social link label');
    const url = requiredText(link['url'], 2048, 'social link URL');
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('The CRM returned an invalid social link URL.'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('The CRM returned an invalid social link URL.');
    return { label, url };
  });
  if (accent !== undefined && !/^#[0-9a-fA-F]{6}$/u.test(accent)) {
    throw new Error('The CRM returned an invalid public accent colour.');
  }
  return {
    name: requiredText(source['name'], 120, 'public website name'), offices,
    ...(legalName === undefined ? {} : { legalName }),
    ...(description === undefined ? {} : { description }),
    ...(accent === undefined ? {} : { accent }),
    ...(rawTeam === undefined ? {} : { team }),
    ...(rawLinks === undefined ? {} : { socialLinks }),
  };
}

function parseState(value: unknown): WebsiteConfigurationState {
  const envelope = object(value);
  const result = object(envelope?.['result']);
  if (!result || typeof result['siteId'] !== 'string' || !identifier.test(result['siteId'])
    || result['configurationSha256'] !== null
      && (typeof result['configurationSha256'] !== 'string' || !sha256.test(result['configurationSha256']))) {
    throw new Error('The CRM returned an invalid website configuration state.');
  }
  let publicOrigin: string | null = null;
  if (result['publicOrigin'] !== undefined && result['publicOrigin'] !== null) {
    if (typeof result['publicOrigin'] !== 'string') throw new Error('The website origin was invalid.');
    let url: URL;
    try { url = new URL(result['publicOrigin']); } catch { throw new Error('The website origin was invalid.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.origin !== result['publicOrigin']) throw new Error('The website origin was invalid.');
    publicOrigin = url.origin;
  }
  const editorAreas = object(result['editorAreas']);
  if (result['editorAreas'] !== undefined && (!publicOrigin
    || typeof editorAreas?.['pages'] !== 'boolean' || typeof editorAreas['news'] !== 'boolean')) {
    throw new Error('The website editor configuration was invalid.');
  }
  const editor = editorAreas ? { editorAreas: { pages: editorAreas['pages'] === true, news: editorAreas['news'] === true } } : {};
  if (result['configuration'] === null) {
    if (result['configurationSha256'] !== null) throw new Error('The CRM returned an invalid website configuration state.');
    return { siteId: result['siteId'], configuration: null, configurationSha256: null, publicOrigin, ...editor };
  }
  if (result['configurationSha256'] === null) throw new Error('The CRM returned an invalid website configuration state.');
  return { siteId: result['siteId'], configuration: parseConfiguration(result['configuration']),
    configurationSha256: result['configurationSha256'], publicOrigin, ...editor };
}

export async function loadWebsiteConfiguration(client: OfficeClient): Promise<WebsiteConfigurationState> {
  return parseState(await client.request<unknown>('/api/crm/website-public-configuration'));
}

export async function saveWebsiteConfiguration(
  client: OfficeClient,
  state: WebsiteConfigurationState,
  configuration: PublicWebsiteConfiguration,
): Promise<WebsiteConfigurationState> {
  return parseState(await client.request<unknown>('/api/crm/website-public-configuration', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirmed: true, input: { siteId: state.siteId, configuration,
      expectedConfigurationSha256: state.configurationSha256 } }),
  }));
}
