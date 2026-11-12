export interface MobileLoginInfo {
  readonly email: string;
  readonly organisationName: string;
  readonly expiresAt: number;
}

export interface MobileLoginRedemption { readonly url: string }

export class MobileLoginRequestError extends Error {
  constructor(message: string, readonly canRetry: boolean) {
    super(message);
    this.name = 'MobileLoginRequestError';
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function createMobileLoginClient(fetchImpl: typeof fetch = fetch) {
  const request = async (path: '/auth/mobile-info' | '/auth/mobile-redeem', token: string): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      response = await fetchImpl(path, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
      });
    } catch {
      throw new MobileLoginRequestError('DSH Office could not reach the server. Check your connection and try again.', true);
    }
    let result: Record<string, unknown> | undefined;
    try { result = record(await response.json()); } catch { /* Handled as an incomplete response below. */ }
    if (result === undefined) throw new MobileLoginRequestError('DSH Office received an incomplete response. Try again.', true);
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new MobileLoginRequestError(typeof result['error'] === 'string' ? result['error'] : 'This sign-in link could not be checked. Create a new link on your signed-in device.', retryable);
    }
    return result;
  };
  return {
    async info(token: string): Promise<MobileLoginInfo> {
      const result = await request('/auth/mobile-info', token);
      if (typeof result['email'] !== 'string' || typeof result['organisationName'] !== 'string'
        || typeof result['expiresAt'] !== 'number' || !Number.isFinite(result['expiresAt'])) {
        throw new MobileLoginRequestError('DSH Office received an incomplete response. Try again.', true);
      }
      return { email: result['email'], organisationName: result['organisationName'], expiresAt: result['expiresAt'] };
    },
    async redeem(token: string): Promise<MobileLoginRedemption> {
      const result = await request('/auth/mobile-redeem', token);
      if (typeof result['url'] !== 'string') throw new MobileLoginRequestError('DSH Office received an incomplete response. Try again.', true);
      return { url: result['url'] };
    },
  };
}

export type MobileLoginClient = ReturnType<typeof createMobileLoginClient>;
