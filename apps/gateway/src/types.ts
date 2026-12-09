import type { EstateJob } from './estate-agents.js';
import type { EstateContainer } from './estate-container.js';
import type { Workspace } from './workspace.js';
import type { GrantVault } from './vault.js';
import type { ServerTiming } from './server-timing.js';

export interface Env {
  ESTATE_JOBS: DurableObjectNamespace<EstateJob>;
  ESTATE_CONTAINERS: DurableObjectNamespace<EstateContainer>;
  ESTATE_VISION_MODEL?: string;
  ESTATE_GUIDED_ORGANISATIONS?: string;
  ESTATE_VOICE_DAILY_MINUTES?: string;
  DEEPGRAM_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  ESTATE_SOCIAL_VIDEO_ORGS?: string;
  ESTATE_SOCIAL_VIDEO_MUSIC?: string;
  ESTATE_SOCIAL_VIDEO_DAILY_GENERATIONS?: string;
  ESTATE_SOCIAL_VIDEO_DAILY_NARRATION_CHARACTERS?: string;
  /** Comma-separated organisation IDs admitted to the temporary live-voice pilot. */
  LIVE_VOICE_ORGANISATIONS?: string;
  /** Server-held OpenAI key used only for the temporary live audio transports. */
  LIVE_VOICE_OPENAI_API_KEY?: string;
  /** Enables durable saved voice work only after the hosted read-only policy is deployed. */
  LIVE_VOICE_SAVED_WORK?: string;
  /** Comma-separated organisation IDs admitted to the native iPhone release. */
  NATIVE_IOS_ORGANISATIONS?: string;
  /** Apple application identifier, including the team prefix, for Associated Domains. */
  NATIVE_IOS_APP_ID?: string;
  APPLE_LOGIN_CLIENT_ID?: string;
  APPLE_LOGIN_TEAM_ID?: string;
  APPLE_LOGIN_KEY_ID?: string;
  APPLE_LOGIN_PRIVATE_KEY?: string;
  /** APNs token credentials used only for opted-in native Live Activities. */
  APPLE_PUSH_TEAM_ID?: string;
  APPLE_PUSH_KEY_ID?: string;
  APPLE_PUSH_PRIVATE_KEY?: string;
  APPLE_PUSH_ENVIRONMENT?: 'development' | 'production';
  INVITATION_EMAIL_FROM?: string;
  INVITATION_EMAIL?: { send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<{ messageId: string }> };
  WEBSITE_PUBLIC_ORIGINS?: string;
  /** Operator-controlled site-to-editor-capability mapping. */
  WEBSITE_EDITOR_AREAS?: string;
  /** Emergency staff-editor kill switch. Publishing cutover remains active. */
  WEBSITE_EDITOR_PAUSED?: string;
  /** Secret JSON map from site ID to the credential held by that site's Worker. */
  WEBSITE_EDITOR_CLIENTS?: string;
  ESTATE_IMAGES?: ImagesBinding;
  TRACE_ARCHIVE?: R2Bucket;
  DB: D1Database; FILES: R2Bucket; ASSETS: Fetcher; CRM?: Fetcher;
  /** Distributed login throttle; absent locally/in tests (in-memory fallback). */
  LOGIN_RATE_LIMITER?: RateLimit;
  WORKSPACES: DurableObjectNamespace<Workspace>;
  GRANTS: DurableObjectNamespace<GrantVault>;
  ENVIRONMENT: 'local' | 'staging' | 'production';
  RELEASE_ID?: string;
  SETUP_ONLY?: string;
  WORKSPACE_ROUTING?: 'shared' | 'subdomain';
  APP_ORIGIN: string; WORKSPACE_DOMAIN: string;
  TOKEN_ENCRYPTION_KEYS: string;
  /** Shared secret CRM presents to the DSH bridge entrypoints. Optional until CRM deploys it. */
  CRM_BRIDGE_SECRET?: string;
  /** Shared secret sent to the estate runtime container; optional rollout (see runtime/estate/server.mjs). */
  ESTATE_BRIDGE_SECRET?: string;
  GOOGLE_LOGIN_CLIENT_ID?: string; GOOGLE_LOGIN_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_SECRET: string;
  MICROSOFT_CLIENT_ID: string; MICROSOFT_CLIENT_SECRET: string; MICROSOFT_TENANT: string;
  MODEL_PROVIDER?: string;
  DEEPSEEK_API_KEY: string; DEEPSEEK_MODEL: string;
  OPENROUTER_API_KEY?: string; OPENROUTER_MODEL?: string;
  OPENROUTER_REASONING_EFFORT?: string;
  MAX_RUN_SECONDS: string;
  MAX_FILE_BYTES: string; MAX_STORAGE_BYTES: string;
  /** SignuDoc e-signature install; absent disables the signing tools. */
  SIGNUDOC_BASE_URL?: string; SIGNUDOC_API_KEY?: string;
  SIGNUDOC_ALLOWED_ROLES?: string; SIGNUDOC_MAX_FILE_BYTES?: string;
  /** OIDC provider for first-party apps; absent disables /oidc. */
  OIDC_CLIENT_ID?: string; OIDC_CLIENT_SECRET?: string; OIDC_REDIRECT_URIS?: string; OIDC_SIGNING_KEY?: string;
  WEBSITE_MEDIA_MAX_STORAGE_BYTES?: string;
}
export interface Principal { userId: string; email: string; name: string; organisationId: string | null; sessionHash: string; activeCrmMembership?: number; }
export interface NativePrincipal extends Principal { deviceId: string; accessHash: string; accessExpiresAt: number; }
export type Role = 'owner' | 'admin' | 'member';
export type Provider = 'google' | 'microsoft';
export interface WorkspaceRecord { id: string; organisation_id: string; user_id: string; deleted_at: number | null; }
export interface ConnectionRecord {
  id: string; organisation_id: string; user_id: string; provider: Provider; subject: string;
  email: string; scopes: string; status: 'connected' | 'needs_auth' | 'disconnected'; generation: number;
}
export interface Grant {
  accessToken: string; refreshToken: string; expiresAt: number; scopes: string[];
  provider: Provider; connectionId: string; generation: number;
}
export type AppBindings = { Bindings: Env; Variables: {
  principal: Principal; officePanelAncestor?: string; serverTiming?: ServerTiming;
  nativePrincipal?: NativePrincipal;
  websiteEditor?: { siteId: string; area: 'news' | 'pages' | 'settings' };
} };
