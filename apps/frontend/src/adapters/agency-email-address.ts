export interface AgencyEmailAddress {
  readonly id: string;
  readonly label: string;
  readonly address: string;
}

export type AgencyEmailAddressValidation = 'agency' | 'settings';

export function parseAgencyEmailAddress(value: unknown, validation: AgencyEmailAddressValidation): AgencyEmailAddress {
  const item = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  if (!item || typeof item['id'] !== 'string' || typeof item['label'] !== 'string' || typeof item['address'] !== 'string') {
    throw new Error(validation === 'agency'
      ? 'The agency email address response was not valid.'
      : 'The email address settings response was not valid.');
  }
  if (validation === 'agency' && (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(item['id'])
    || item['label'].length < 1 || item['label'].length > 80
    || item['address'].length < 3 || item['address'].length > 254)) {
    throw new Error('The agency email address response was not valid.');
  }
  return { id: item['id'], label: item['label'], address: item['address'] };
}
