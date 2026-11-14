import type { Env, Provider } from './types.js';

export type Capability = 'mail' | 'calendar' | 'calendar-write' | 'calendar-shared-write' | 'files' | 'sharepoint';
export function providerConfig(env: Env, provider: Provider) {
  if (provider === 'google') return {
    clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
    authorization: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token', revoke: 'https://oauth2.googleapis.com/revoke',
    identityScopes: ['openid', 'email', 'profile'],
    scopes: {
      mail: ['https://www.googleapis.com/auth/gmail.readonly'],
      calendar: ['https://www.googleapis.com/auth/calendar.events.readonly'],
      'calendar-write': ['https://www.googleapis.com/auth/calendar.events'],
      files: ['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/documents.readonly', 'https://www.googleapis.com/auth/spreadsheets.readonly', 'https://www.googleapis.com/auth/presentations.readonly'],
      sharepoint: [], 'calendar-shared-write': [],
    },
  };
  const tenant = env.MICROSOFT_TENANT || 'organizations';
  if (!/^(organizations|common|[0-9a-f-]{36})$/.test(tenant)) throw new Error('Invalid Microsoft tenant configuration');
  return {
    clientId: env.MICROSOFT_CLIENT_ID, clientSecret: env.MICROSOFT_CLIENT_SECRET,
    authorization: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, revoke: null,
    identityScopes: ['openid', 'email', 'profile', 'offline_access', 'https://graph.microsoft.com/User.Read'],
    scopes: {
      mail: ['https://graph.microsoft.com/Mail.Read', 'https://graph.microsoft.com/Mail.Read.Shared'], calendar: ['https://graph.microsoft.com/Calendars.Read'], 'calendar-write': ['https://graph.microsoft.com/Calendars.ReadWrite'],
      files: ['https://graph.microsoft.com/Files.Read'], sharepoint: ['https://graph.microsoft.com/Sites.Read.All'], 'calendar-shared-write': ['https://graph.microsoft.com/Calendars.ReadWrite.Shared'],
    },
  };
}
export function requestedScopes(env: Env, provider: Provider, capabilities: Capability[]): string[] {
  const c = providerConfig(env, provider);
  return [...new Set([...c.identityScopes, ...capabilities.flatMap(k => c.scopes[k])])];
}
export function hasScope(scopes: string[], required: string): boolean {
  return scopes.some(s => s === required || s === `https://graph.microsoft.com/${required}`);
}
