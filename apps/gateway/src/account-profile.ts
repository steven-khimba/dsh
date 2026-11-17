import { estateVoiceEnabled } from './estate-voice.js';
import { getCrmAccess } from './crm-access.js';
import { loginConfigured } from './oidc.js';
import { modelConfigured } from './model.js';
import { officeLogoURL } from './office-logo.js';
import { userTheme } from './theme.js';
import type { Env, Principal, Role } from './types.js';
import type { ServerTiming } from './server-timing.js';

export const agencyExperienceEnabled = (env: Env, organisationId: string) =>
  (env.ESTATE_GUIDED_ORGANISATIONS ?? '').split(',').some(id => id.trim() === organisationId);

/** Build the single account-profile contract used by both API reads and embedded-panel bootstrap. */
export async function accountProfile(env: Env, principal: Principal | null, timing?: ServerTiming) {
  const accountURL = env.WORKSPACE_ROUTING === 'shared' ? `${env.APP_ORIGIN}/account` : env.APP_ORIGIN;
  const loginProviders = { google: loginConfigured(env), microsoft: false };
  const login = { loginConfigured: loginProviders.google, loginProviders };
  if (!principal) return { authenticated: false as const, environment: env.ENVIRONMENT, accountURL, ...login };

  const measure = <T>(name: string, operation: () => Promise<T>) => timing?.measure(name, operation) ?? operation();
  const organisations = await measure('profile_orgs', () => env.DB.prepare(`SELECT o.id,o.name,m.role,e.enabled AS estate_enabled,l.version AS logo_version
    FROM memberships m JOIN organisations o ON o.id=m.organisation_id
    LEFT JOIN estate_settings e ON e.organisation_id=o.id
    LEFT JOIN organisation_logos l ON l.organisation_id=o.id
    WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
    .bind(principal.userId).all<{ id: string; name: string; role: Role; estate_enabled: number | null; logo_version: string | null }>());
  const selected = organisations.results.find(org => org.id === principal.organisationId);
  const agencyExperience = selected?.estate_enabled === 1 && agencyExperienceEnabled(env, selected.id);
  const voice = agencyExperience
    ? measure('profile_voice', () => estateVoiceEnabled(env, selected.id))
    : Promise.resolve(agencyExperience);
  const [voiceEnabled, theme, crmAccess] = await Promise.all([
    voice,
    measure('profile_theme', () => userTheme(env, principal.userId)),
    measure('profile_crm', () => getCrmAccess(env, principal)),
  ]);
  return {
    authenticated: true as const,
    user: { id: principal.userId, email: principal.email, name: principal.name },
    organisationId: selected?.id ?? null,
    organisations: organisations.results.map(({ id, name, role }) => ({ id, name, role })),
    estateAgents: { enabled: selected?.estate_enabled === 1, voiceEnabled },
    agencyExperience,
    officeLogoURL: selected?.logo_version ? officeLogoURL(selected.id, selected.logo_version) : null,
    providers: {
      google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
      microsoft: Boolean(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET),
    },
    modelConfigured: modelConfigured(env),
    theme,
    accountURL,
    ...login,
    ...crmAccess,
  };
}

export type AccountProfile = Awaited<ReturnType<typeof accountProfile>>;
