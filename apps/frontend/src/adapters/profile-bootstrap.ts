import { isOfficeProfile, type AuthenticatedOfficeProfile } from '../contracts/account.js';

function decode(value: string): unknown {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

/** Read only server-authenticated panel bootstrap data, fenced to its injected user and organisation. */
export function parseOfficeProfileBootstrap(
  encoded: string | undefined,
  expectedUserId: string | undefined,
  expectedOrganisationId: string | undefined,
): AuthenticatedOfficeProfile | null {
  if (!encoded || !expectedUserId || !expectedOrganisationId) return null;
  try {
    const profile = decode(encoded);
    if (!isOfficeProfile(profile) || !profile.authenticated
      || profile.user.id !== expectedUserId
      || profile.organisationId !== expectedOrganisationId
      || !profile.organisations.some(organisation => organisation.id === expectedOrganisationId)) return null;
    return profile;
  } catch {
    return null;
  }
}

export function readOfficeProfileBootstrap(root?: Readonly<Record<string, string | undefined>>): AuthenticatedOfficeProfile | null {
  const browser = globalThis as unknown as {
    readonly document?: { readonly documentElement: { readonly dataset: Readonly<Record<string, string | undefined>> } };
  };
  const source = root ?? browser.document?.documentElement.dataset ?? {};
  return parseOfficeProfileBootstrap(source['officeProfile'], source['officeUserId'], source['officeOrganisationId']);
}
