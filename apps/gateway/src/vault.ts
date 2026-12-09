import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import type { Env, Grant } from './types.js';
import { now, seal, unseal, boundedJson } from './security.js';
import { googleConsentMarker, googleConsentScopes, providerConfig } from './providers.js';

const tokenResponse = z.object({ access_token: z.string().min(1), refresh_token: z.string().optional(), expires_in: z.number().positive(), scope: z.string().optional() });
const microsoftGraphScopePrefix = 'https://graph.microsoft.com/';
const scopeSet = (scopes: string[], provider: Grant['provider']) => new Set(scopes.map(scope =>
  provider === 'microsoft' && scope.startsWith(microsoftGraphScopePrefix)
    ? scope.slice(microsoftGraphScopePrefix.length)
    : scope));
const sameScopes = (left: string[], right: string[], provider: Grant['provider']) => {
  const leftSet = scopeSet(left, provider); const rightSet = scopeSet(right, provider);
  return leftSet.size === rightSet.size && [...leftSet].every(scope => rightSet.has(scope));
};
interface StagedGrant { connectionId: string; generation: number; encrypted: string; stagedAt: number; markerHash: string; markerPurpose: string; sessionHash: string; }
const stagedGrantRecoveryDelay = 600;
export class GrantVault extends DurableObject<Env> {
  private refreshing = new Map<number, Promise<Grant>>();
  async save(grant: Grant): Promise<void> {
    const encrypted = await seal(grant, grant.connectionId, this.env.TOKEN_ENCRYPTION_KEYS);
    await this.ctx.storage.transaction(async tx => {
      const generation = await tx.get<number>('generation') ?? 0;
      const revoked = await tx.get<number>('revoked') ?? 0;
      if (grant.generation < generation || grant.generation <= revoked) throw new Error('Connection has changed');
      await tx.put({ connectionId: grant.connectionId, generation: grant.generation, encrypted });
    });
  }
  /** Keep a reconnect token inaccessible until its D1 generation is committed. */
  async stage(grant: Grant, markerHash: string, markerPurpose: string, sessionHash: string): Promise<void> {
    const previousStage = await this.ctx.storage.get<StagedGrant>('staged');
    if (previousStage) await this.reconcileStage(previousStage);
    const encrypted = await seal(grant, grant.connectionId, this.env.TOKEN_ENCRYPTION_KEYS);
    await this.ctx.storage.transaction(async tx => {
      const generation = await tx.get<number>('generation') ?? 0;
      const revoked = await tx.get<number>('revoked') ?? 0;
      const staged = await tx.get<StagedGrant>('staged');
      if (grant.generation <= generation || grant.generation <= revoked) throw new Error('Connection has changed');
      if (staged) throw new Error('Connection sign-in is already pending');
      const stagedAt = now();
      await tx.put('staged', { connectionId: grant.connectionId, generation: grant.generation, encrypted, stagedAt, markerHash, markerPurpose, sessionHash });
      await tx.setAlarm((stagedAt + stagedGrantRecoveryDelay) * 1000);
    });
  }
  async alarm(): Promise<void> {
    const staged = await this.ctx.storage.get<StagedGrant>('staged');
    if (!staged) return;
    await this.reconcileStage(staged);
  }
  async promote(connectionId: string, generation: number): Promise<void> {
    if (await this.promotePending(connectionId, generation)) return;
    const active = await this.ctx.storage.get(['connectionId', 'generation', 'encrypted']);
    if (active.get('connectionId') !== connectionId || active.get('generation') !== generation
      || typeof active.get('encrypted') !== 'string') throw new Error('Connection grant is not ready');
  }
  /** Discard only after proving D1 did not commit this generation. */
  async discard(connectionId: string, generation: number): Promise<void> {
    const staged = await this.ctx.storage.get<StagedGrant>('staged');
    if (staged?.connectionId === connectionId && staged.generation === generation) await this.reconcileStage(staged);
  }
  async disconnectLocal(connectionId: string, generation: number): Promise<void> {
    await this.removeLocal(connectionId, generation);
  }
  private async removeLocal(connectionId: string, generation: number): Promise<string | undefined> {
    return this.ctx.storage.transaction(async tx => {
      const storedConnectionId = await tx.get<string>('connectionId');
      if (storedConnectionId !== undefined && storedConnectionId !== connectionId) {
        throw new Error('Connection grant does not match the disconnect request');
      }
      const current = await tx.get<string>('encrypted');
      const savedGeneration = await tx.get<number>('generation') ?? 0;
      if (savedGeneration > generation) return undefined;
      const staged = await tx.get<StagedGrant>('staged');
      await tx.put({ generation, revoked: generation }); await tx.delete('encrypted');
      if (!staged || staged.generation <= generation) await tx.delete('staged');
      return current;
    });
  }
  async access(connectionId: string, generation: number): Promise<string> {
    await this.promotePending(connectionId, generation);
    const grant = await this.read(connectionId, generation);
    if (grant.provider === 'google' && !grant.scopes.includes(googleConsentMarker)) {
      throw new Error('Reconnect this Google account to confirm its permissions for this organisation');
    }
    const live = await this.env.DB.prepare("SELECT id FROM connections WHERE id=? AND generation=? AND status='connected'").bind(connectionId, generation).first();
    if (!live) throw new Error('Connection has been disconnected');
    let resolved = grant;
    if (grant.expiresAt <= now() + 60) {
      let refreshing = this.refreshing.get(generation);
      if (!refreshing) { refreshing = this.refresh(grant).finally(() => this.refreshing.delete(generation)); this.refreshing.set(generation, refreshing); }
      resolved = await refreshing;
    }
    const stillLive = await this.env.DB.prepare("SELECT id FROM connections WHERE id=? AND generation=? AND status='connected'").bind(connectionId, generation).first();
    if (!stillLive) throw new Error('Connection has been disconnected');
    return resolved.accessToken;
  }
  private async promotePending(connectionId: string, generation: number): Promise<boolean> {
    const staged = await this.ctx.storage.get<StagedGrant>('staged');
    if (staged?.connectionId !== connectionId || staged.generation !== generation) return false;
    const live = await this.env.DB.prepare("SELECT id FROM connections WHERE id=? AND generation=? AND status='connected'")
      .bind(connectionId, generation).first();
    if (!live) return false;
    return this.ctx.storage.transaction(async tx => {
      const pending = await tx.get<StagedGrant>('staged');
      if (pending?.connectionId !== connectionId || pending.generation !== generation) {
        return (await tx.get<number>('generation')) === generation;
      }
      const revoked = await tx.get<number>('revoked') ?? 0;
      if (generation <= revoked) { await tx.delete('staged'); return false; }
      const activeGeneration = await tx.get<number>('generation') ?? 0;
      if (activeGeneration > generation) { await tx.delete('staged'); return false; }
      await tx.put({ connectionId, generation, encrypted: pending.encrypted });
      await tx.delete('staged');
      return true;
    });
  }
  private async reconcileStage(staged: StagedGrant): Promise<void> {
    const [, live] = await this.env.DB.batch([
      this.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=?')
        .bind(staged.markerHash, staged.markerPurpose, staged.sessionHash),
      this.env.DB.prepare("SELECT id FROM connections WHERE id=? AND generation=? AND status='connected'")
        .bind(staged.connectionId, staged.generation),
    ]);
    if (live?.results.length) {
      await this.promotePending(staged.connectionId, staged.generation);
      return;
    }
    await this.ctx.storage.transaction(async tx => {
      const pending = await tx.get<StagedGrant>('staged');
      if (pending?.connectionId === staged.connectionId && pending.generation === staged.generation
        && pending.markerHash === staged.markerHash) await tx.delete('staged');
    });
  }
  private async read(connectionId: string, generation: number): Promise<Grant> {
    const record = await this.ctx.storage.get(['connectionId', 'generation', 'encrypted']);
    if (record.get('connectionId') !== connectionId || record.get('generation') !== generation || typeof record.get('encrypted') !== 'string') throw new Error('Connection requires authentication');
    return unseal<Grant>(record.get('encrypted') as string, connectionId, this.env.TOKEN_ENCRYPTION_KEYS);
  }
  private async refresh(grant: Grant): Promise<Grant> {
    const config = providerConfig(this.env, grant.provider);
    const response = await fetch(config.token, {
      method: 'POST', body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
        grant_type: 'refresh_token', refresh_token: grant.refreshToken }), signal: AbortSignal.timeout(20000), redirect: 'manual',
    });
    if (!response.ok) {
      if (response.status === 400 || response.status === 401) await this.env.DB.prepare(`UPDATE connections SET status='needs_auth' WHERE id=? AND generation=?`).bind(grant.connectionId, grant.generation).run();
      throw new Error(response.status === 429 || response.status >= 500 ? 'Provider temporarily unavailable' : 'Reconnect this office account');
    }
    const token = tokenResponse.parse(await boundedJson(response, 1024 * 1024));
    await this.read(grant.connectionId, grant.generation);
    const confirmedScopes = grant.provider === 'google'
      ? grant.scopes.filter(scope => scope !== googleConsentMarker)
      : grant.scopes;
    const refreshedScopes = token.scope === undefined
      ? confirmedScopes
      : grant.provider === 'google'
        ? googleConsentScopes(confirmedScopes, token.scope)
        : token.scope.split(/\s+/u).filter(Boolean);
    if (!refreshedScopes || !sameScopes(confirmedScopes, refreshedScopes, grant.provider)) {
      await this.env.DB.prepare(`UPDATE connections SET status='needs_auth' WHERE id=? AND generation=?`)
        .bind(grant.connectionId, grant.generation).run();
      throw new Error(`Reconnect this ${grant.provider === 'google' ? 'Google' : 'Microsoft'} account to confirm its permissions for this organisation`);
    }
    const next: Grant = { ...grant, accessToken: token.access_token, refreshToken: token.refresh_token ?? grant.refreshToken,
      expiresAt: now() + token.expires_in };
    // The provider may already have rotated the refresh token, so a failed
    // save must not simply drop `next`. Retry once, then fall back to a
    // still-valid stored grant if another refresh landed meanwhile.
    let saved = false;
    let saveError: unknown;
    for (let attempt = 0; attempt < 2 && !saved; attempt += 1) {
      try { await this.save(next); saved = true; }
      catch (error) { saveError = error; }
    }
    if (!saved) {
      const current = await this.read(grant.connectionId, grant.generation).catch(() => undefined);
      if (current && current.expiresAt > now()) return current;
      throw saveError instanceof Error ? saveError : new Error('Connection grant could not be stored');
    }
    return next;
  }
}
