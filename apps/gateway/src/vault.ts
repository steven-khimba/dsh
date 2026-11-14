import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import type { Env, Grant } from './types.js';
import { boundedBody, now, seal, unseal } from './security.js';
import { providerConfig } from './providers.js';

const tokenResponse = z.object({ access_token: z.string().min(1), refresh_token: z.string().optional(), expires_in: z.number().positive(), scope: z.string().optional() });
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
  async disconnect(connectionId: string, generation: number): Promise<void> {
    const current = await this.ctx.storage.transaction(async tx => {
      const current = await tx.get<string>('encrypted');
      const savedGeneration = await tx.get<number>('generation') ?? 0;
      if (savedGeneration > generation) return undefined;
      await tx.put({ generation, revoked: generation }); await tx.delete('encrypted');
      return current;
    });
    if (current) {
      const grant = await unseal<Grant>(current, connectionId, this.env.TOKEN_ENCRYPTION_KEYS);
      const config = providerConfig(this.env, grant.provider);
      if (config.revoke) {
        const result = await fetch(config.revoke, { method: 'POST', body: new URLSearchParams({ token: grant.refreshToken }), signal: AbortSignal.timeout(10000), redirect: 'manual' });
        if (!result.ok && result.status !== 400) throw new Error('Local access removed; provider revocation requires retry');
      }
    }
  }
  async access(connectionId: string, generation: number): Promise<string> {
    const grant = await this.read(connectionId, generation);
    let resolved = grant;
    if (grant.expiresAt <= now() + 60) {
      let refreshing = this.refreshing.get(generation);
      if (!refreshing) { refreshing = this.refresh(grant).finally(() => this.refreshing.delete(generation)); this.refreshing.set(generation, refreshing); }
      resolved = await refreshing;
    }
    const live = await this.env.DB.prepare("SELECT id FROM connections WHERE id=? AND generation=? AND status='connected'").bind(connectionId, generation).first();
    if (!live) throw new Error('Connection has been disconnected');
    return resolved.accessToken;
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
    const token = tokenResponse.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
      .decode(await boundedBody(response, 1024 * 1024))));
    await this.read(grant.connectionId, grant.generation);
    const next: Grant = { ...grant, accessToken: token.access_token, refreshToken: token.refresh_token ?? grant.refreshToken,
      expiresAt: now() + token.expires_in, scopes: token.scope?.split(' ') ?? grant.scopes };
    await this.save(next);
    return next;
  }
}
