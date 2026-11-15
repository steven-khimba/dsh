import type { OfficeClient } from './office-client.js';

const sha256 = /^[a-f0-9]{64}$/u;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;
const telephoneCharacters = /^\+?[0-9(). -]+$/u;

type JsonRecord = Record<string, unknown>;

export interface PublicWebsiteOffice {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  readonly telephone?: string | undefined;
  readonly email?: string | undefined;
}

export interface PublicWebsiteConfiguration {
  readonly name: string;
  readonly legalName?: string | undefined;
  readonly description?: string | undefined;
  readonly accent?: string | undefined;
  readonly offices: readonly PublicWebsiteOffice[];
}

export interface WebsiteConfigurationState {
  readonly siteId: string;
  readonly configuration: PublicWebsiteConfiguration | null;
  readonly configurationSha256: string | null;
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

function parseConfiguration(value: unknown): PublicWebsiteConfiguration {
  const source = object(value);
  if (!source || !Array.isArray(source['offices']) || source['offices'].length < 1 || source['offices'].length > 20) {
    throw new Error('The CRM returned an invalid public website configuration.');
  }
  const offices = source['offices'].map((office): PublicWebsiteOffice => {
    const item = object(office);
    if (!item) throw new Error('The CRM returned an invalid public office.');
    const email = optionalText(item['email'], 320, 'public office email');
    const telephone = optionalTelephone(item['telephone']);
    return {
      id: requiredText(item['id'], 100, 'public office identifier'),
      name: requiredText(item['name'], 120, 'public office name'),
      address: requiredText(item['address'], 500, 'public office address'),
      ...(telephone === undefined ? {} : { telephone }),
      ...(email === undefined ? {} : { email }),
    };
  });
  if (new Set(offices.map(office => office.id)).size !== offices.length
    || offices.some(office => !identifier.test(office.id))) {
    throw new Error('The CRM returned duplicate or invalid public office identifiers.');
  }
  const legalName = optionalText(source['legalName'], 200, 'public legal name');
  const description = optionalText(source['description'], 1_000, 'public description');
  const accent = optionalText(source['accent'], 7, 'public accent colour');
  if (accent !== undefined && !/^#[0-9a-fA-F]{6}$/u.test(accent)) {
    throw new Error('The CRM returned an invalid public accent colour.');
  }
  return {
    name: requiredText(source['name'], 120, 'public website name'), offices,
    ...(legalName === undefined ? {} : { legalName }),
    ...(description === undefined ? {} : { description }),
    ...(accent === undefined ? {} : { accent }),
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
  if (result['configuration'] === null) {
    if (result['configurationSha256'] !== null) throw new Error('The CRM returned an invalid website configuration state.');
    return { siteId: result['siteId'], configuration: null, configurationSha256: null };
  }
  if (result['configurationSha256'] === null) throw new Error('The CRM returned an invalid website configuration state.');
  return { siteId: result['siteId'], configuration: parseConfiguration(result['configuration']),
    configurationSha256: result['configurationSha256'] };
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
