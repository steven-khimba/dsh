export interface AgencyEmailAddress {
  readonly id: string;
  readonly label: string;
  readonly address: string;
}

export interface SharedMailboxMessage {
  readonly id: string;
  readonly subject: string;
  readonly from: string;
  readonly to?: string;
  readonly date: string;
  readonly snippet: string;
  readonly unread: boolean;
}

export interface SharedMailboxPage {
  readonly messages: readonly SharedMailboxMessage[];
  readonly nextCursor?: string;
}

export interface SharedMailboxDetail extends SharedMailboxMessage {
  readonly text?: string;
}

type UnknownRecord = Record<string, unknown>;

const record = (value: unknown): UnknownRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : undefined;

async function responseJSON(response: Response): Promise<unknown> {
  const value: unknown = await response.json().then((result: unknown) => result).catch(() => undefined);
  if (!response.ok) {
    const message = record(value)?.['message'];
    throw new Error(typeof message === 'string' && message.length > 0 ? message : 'Email could not be loaded.');
  }
  return value;
}

function requestHeaders(organisationId: string): HeadersInit {
  return { accept: 'application/json', 'x-office-organisation': organisationId };
}

function parseAddress(value: unknown): AgencyEmailAddress {
  const item = record(value);
  if (!item || typeof item['id'] !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(item['id'])
    || typeof item['label'] !== 'string' || item['label'].length < 1 || item['label'].length > 80
    || typeof item['address'] !== 'string' || item['address'].length < 3 || item['address'].length > 254) {
    throw new Error('The agency email address response was not valid.');
  }
  return { id: item['id'], label: item['label'], address: item['address'] };
}

function parseMessage(value: unknown): SharedMailboxMessage {
  const item = record(value);
  if (!item || typeof item['id'] !== 'string' || typeof item['subject'] !== 'string'
    || typeof item['from'] !== 'string' || typeof item['date'] !== 'string'
    || typeof item['snippet'] !== 'string' || typeof item['unread'] !== 'boolean'
    || item['to'] !== undefined && typeof item['to'] !== 'string') {
    throw new Error('Microsoft returned an invalid email response.');
  }
  return {
    id: item['id'], subject: item['subject'], from: item['from'], date: item['date'],
    snippet: item['snippet'], unread: item['unread'],
    ...(typeof item['to'] === 'string' ? { to: item['to'] } : {}),
  };
}

export async function loadAgencyEmailAddresses(organisationId: string, signal?: AbortSignal): Promise<readonly AgencyEmailAddress[]> {
  const response = await fetch('/api/agency-email-addresses', {
    credentials: 'same-origin', headers: requestHeaders(organisationId), ...(signal ? { signal } : {}),
  });
  const value = record(await responseJSON(response));
  if (!value || value['organisationId'] !== organisationId || !Array.isArray(value['addresses'])) {
    throw new Error('The agency email addresses belong to a different organisation.');
  }
  const addresses = value['addresses'].map(parseAddress);
  if (addresses.length > 20 || new Set(addresses.map(item => item.id)).size !== addresses.length) {
    throw new Error('The agency email address response was not valid.');
  }
  return addresses;
}

export function createSharedMailboxClient(organisationId: string) {
  const get = async (path: string, signal?: AbortSignal): Promise<unknown> => {
    const response = await fetch(path, { credentials: 'same-origin', headers: requestHeaders(organisationId), ...(signal ? { signal } : {}) });
    return responseJSON(response);
  };
  return {
    async list(mailboxId: string, cursor?: string, signal?: AbortSignal): Promise<SharedMailboxPage> {
      const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      const value = record(await get(`/api/email/microsoft/shared/${encodeURIComponent(mailboxId)}/inbox${suffix}`, signal));
      if (!value || !Array.isArray(value['messages']) || value['nextCursor'] !== undefined && typeof value['nextCursor'] !== 'string') {
        throw new Error('Microsoft returned an invalid mailbox response.');
      }
      return {
        messages: value['messages'].map(parseMessage),
        ...(typeof value['nextCursor'] === 'string' ? { nextCursor: value['nextCursor'] } : {}),
      };
    },
    async read(mailboxId: string, messageId: string, signal?: AbortSignal): Promise<SharedMailboxDetail> {
      const value = record(await get(`/api/email/microsoft/shared/${encodeURIComponent(mailboxId)}/messages/${encodeURIComponent(messageId)}`, signal));
      const detail = parseMessage(value?.['message']);
      const message = record(value?.['message']);
      if (message?.['text'] !== undefined && typeof message['text'] !== 'string') {
        throw new Error('Microsoft returned an invalid message response.');
      }
      return { ...detail, ...(typeof message?.['text'] === 'string' ? { text: message['text'] } : {}) };
    },
  };
}

export type SharedMailboxClient = ReturnType<typeof createSharedMailboxClient>;
