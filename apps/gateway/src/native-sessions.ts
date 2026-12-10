import { HTTPException } from 'hono/http-exception';
import { audit } from './db.js';
import { hash, now, randomToken, seal, unseal, token43Pattern } from './security.js';
import type { Env, NativePrincipal } from './types.js';

const accessLifetime = 15 * 60;
const inactivityLifetime = 30 * 86400;
const absoluteLifetime = 90 * 86400;
const recoveryLifetime = 60;

export const nativeTokenPattern = token43Pattern;

function pilotOrganisations(env: Env): string[] {
  return (env.NATIVE_IOS_ORGANISATIONS ?? '').split(',').map(id => id.trim()).filter(Boolean);
}

export const nativeLoginEnabled = (env: Env): boolean => pilotOrganisations(env).length > 0;
export const nativeOrganisationEnabled = (env: Env, id: string): boolean => pilotOrganisations(env).includes(id);

// Bind the pilot configuration to the same query that checks active membership.
const eligibleOrganisations = (user: '?' | 's.user_id') => `SELECT m.organisation_id FROM memberships m
  JOIN organisations o ON o.id=m.organisation_id AND o.deleted_at IS NULL
  WHERE m.user_id=${user} AND m.status='active' AND m.role IN ('owner','admin','member')
    AND m.organisation_id IN (SELECT value FROM json_each(?))`;

const denied = () => new HTTPException(401, { message: 'Sign in to continue' });

export interface NativeCredentials {
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

function credentials(deviceId: string, time: number, absoluteExpiry: number): NativeCredentials {
  return {
    deviceId,
    accessToken: randomToken(),
    refreshToken: randomToken(),
    accessExpiresAt: Math.min(time + accessLifetime, absoluteExpiry),
    refreshExpiresAt: Math.min(time + inactivityLifetime, absoluteExpiry),
  };
}

export async function issueNativeSession(env: Env, userId: string): Promise<NativeCredentials> {
  const time = now();
  const absoluteExpiry = time + absoluteLifetime;
  const pair = credentials(crypto.randomUUID(), time, absoluteExpiry);
  const [accessHash, refreshHash] = await Promise.all([hash(pair.accessToken), hash(pair.refreshToken)]);
  const saved = await env.DB.prepare(`WITH eligible AS (${eligibleOrganisations('?')})
    INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at,token_kind,device_id,
      access_hash,access_expires_at,refresh_hash,absolute_expires_at,last_used_at)
    SELECT ?,?,(SELECT CASE WHEN count(*)=1 THEN min(organisation_id) END FROM eligible),?,?,'ios',?,?,?,?,?,?
    WHERE EXISTS(SELECT 1 FROM eligible) RETURNING device_id`)
    .bind(userId, JSON.stringify(pilotOrganisations(env)), randomToken(), userId, pair.refreshExpiresAt, time,
      pair.deviceId, accessHash, pair.accessExpiresAt, refreshHash, absoluteExpiry, time).first();
  if (!saved) throw new HTTPException(403, { message: 'Native iOS access is unavailable for this account' });
  return pair;
}

interface RefreshRow {
  token_hash: string;
  device_id: string;
  absolute_expires_at: number;
  refresh_hash: string;
  refresh_request_id: string | null;
  refresh_recovery_until: number | null;
  refresh_recovery_payload: string | null;
}

const recoveryBinding = (session: string, request: string) => `ios-refresh:${session}:${request}`;

/** Issue a native session and audit the login; if the audit write fails the
 * just-issued device session is deleted, so an unaudited login never stands. */
export async function issueAuditedNativeSession(env: Env, userId: string): Promise<NativeCredentials> {
  const credentials = await issueNativeSession(env, userId);
  const selected = await env.DB.prepare(`SELECT organisation_id FROM sessions
    WHERE token_kind='ios' AND user_id=? AND device_id=?`).bind(userId, credentials.deviceId)
    .first<{ organisation_id: string | null }>();
  try {
    await audit(env, 'login', 'success', { userId, organisationId: selected?.organisation_id ?? null });
  } catch (error) {
    await env.DB.prepare(`DELETE FROM sessions WHERE token_kind='ios' AND user_id=? AND device_id=?`)
      .bind(userId, credentials.deviceId).run();
    throw error;
  }
  return credentials;
}

export async function refreshNativeSession(env: Env, token: string, requestId: string): Promise<NativeCredentials> {
  if (!nativeLoginEnabled(env) || !nativeTokenPattern.test(token)) throw denied();
  const refreshHash = await hash(token);
  const organisations = JSON.stringify(pilotOrganisations(env));

  // One retry covers a concurrent rotation. The database remains the authority
  // even when different Worker instances process requests from the same device.
  for (let attempt = 0; attempt < 2; attempt++) {
    const time = now();
    const row = await env.DB.prepare(`SELECT token_hash,device_id,absolute_expires_at,refresh_hash,
        refresh_request_id,refresh_recovery_until,refresh_recovery_payload FROM sessions s
      WHERE s.token_kind='ios' AND s.expires_at>? AND s.absolute_expires_at>?
        AND (s.refresh_hash=? OR (s.previous_refresh_hash=? AND s.refresh_recovery_until>?))
        AND EXISTS(${eligibleOrganisations('s.user_id')})`)
      .bind(time, time, refreshHash, refreshHash, time, organisations).first<RefreshRow>();
    if (!row) throw denied();

    if (row.refresh_hash !== refreshHash) {
      if (row.refresh_request_id !== requestId) {
        // Deliberate (owner-confirmed): a superseded refresh token replayed
        // under a different request is treated as theft and the device
        // session is deleted, forcing re-authentication on that device.
        await env.DB.prepare(`DELETE FROM sessions WHERE token_kind='ios' AND token_hash=?
          AND previous_refresh_hash=? AND refresh_recovery_until>?`)
          .bind(row.token_hash, refreshHash, now()).run();
        throw denied();
      }
      if (!row.refresh_recovery_payload || !row.refresh_recovery_until || row.refresh_recovery_until <= now()) throw denied();
      return unseal<NativeCredentials>(row.refresh_recovery_payload, recoveryBinding(row.token_hash, requestId), env.TOKEN_ENCRYPTION_KEYS);
    }

    const pair = credentials(row.device_id, time, row.absolute_expires_at);
    const [accessHash, nextRefreshHash, recovery] = await Promise.all([
      hash(pair.accessToken), hash(pair.refreshToken), seal(pair, recoveryBinding(row.token_hash, requestId), env.TOKEN_ENCRYPTION_KEYS),
    ]);
    const updateTime = now();
    const updated = await env.DB.prepare(`UPDATE sessions AS s SET access_hash=?,access_expires_at=?,refresh_hash=?,
        expires_at=?,last_used_at=?,previous_refresh_hash=?,refresh_request_id=?,refresh_recovery_until=?,refresh_recovery_payload=?
      WHERE token_hash=? AND token_kind='ios' AND refresh_hash=? AND expires_at>? AND absolute_expires_at>?
        AND EXISTS(${eligibleOrganisations('s.user_id')}) RETURNING token_hash`)
      .bind(accessHash, pair.accessExpiresAt, nextRefreshHash, pair.refreshExpiresAt, updateTime, refreshHash, requestId,
        updateTime + recoveryLifetime, recovery, row.token_hash, refreshHash, updateTime, updateTime, organisations).first();
    if (updated) return pair;
  }
  throw denied();
}

export async function readNativePrincipal(env: Env, access: string): Promise<NativePrincipal | null> {
  if (!nativeLoginEnabled(env) || !nativeTokenPattern.test(access)) return null;
  const accessHash = await hash(access);
  const time = now();
  const row = await env.DB.prepare(`WITH eligible AS (
      SELECT s.token_hash, m.organisation_id FROM sessions s
      JOIN memberships m ON m.user_id=s.user_id AND m.status='active' AND m.role IN ('owner','admin','member')
      JOIN organisations o ON o.id=m.organisation_id AND o.deleted_at IS NULL
      WHERE s.token_kind='ios' AND s.access_hash=? AND m.organisation_id IN (SELECT value FROM json_each(?))
    ) SELECT u.id AS userId,u.email,u.name,s.token_hash AS sessionHash,s.device_id AS deviceId,
      s.access_expires_at AS accessExpiresAt,e.organisation_id AS organisationId,(e.organisation_id IS NOT NULL) AS activeCrmMembership
    FROM sessions s JOIN users u ON u.id=s.user_id
    LEFT JOIN eligible e ON e.token_hash=s.token_hash AND e.organisation_id=s.organisation_id
    WHERE s.token_kind='ios' AND s.access_hash=? AND s.access_expires_at>? AND s.expires_at>? AND s.absolute_expires_at>?
      AND EXISTS(SELECT 1 FROM eligible)`)
    .bind(accessHash, JSON.stringify(pilotOrganisations(env)), accessHash, time, time, time)
    .first<Omit<NativePrincipal, 'accessHash'>>();
  return row ? { ...row, accessHash } : null;
}

export async function selectNativeOrganisation(env: Env, principal: NativePrincipal, organisationId: string): Promise<void> {
  const time = now();
  const updated = await env.DB.prepare(`UPDATE sessions SET organisation_id=?
    WHERE token_kind='ios' AND token_hash=? AND access_hash=? AND access_expires_at>? AND expires_at>? AND absolute_expires_at>?
      AND ? IN (${eligibleOrganisations('?')}) RETURNING token_hash`)
    .bind(organisationId, principal.sessionHash, principal.accessHash, time, time, time,
      organisationId, principal.userId, JSON.stringify(pilotOrganisations(env))).first();
  if (!updated) throw new HTTPException(403, { message: 'Organisation access is not permitted' });
}
