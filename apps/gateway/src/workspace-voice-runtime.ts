import { z } from 'zod';
import { LiveVoiceConnection, liveVoiceEnabled, reserveLiveVoiceAdmission, type LiveVoiceRuntime } from './live-voice.js';
import { boundedBody } from './security.js';
import type { PropertySessionBinding } from './workspace-store.js';
import { WorkspaceRuntime } from './workspace-runtime.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';

export interface LiveVoiceLease {
  sourceSessionId?: string;
  authorised(): Promise<boolean>;
  lifetime: AbortController;
  epoch?: string;
}

const requestTimeoutSeconds = { start: 65, turn: 600, end: 30, stop: 30 } as const;

export abstract class WorkspaceVoiceRuntime extends WorkspaceRuntime {
  private liveVoice?: LiveVoiceConnection;
  private liveVoiceNegotiating = false;
  private browserRevocation = 0;
  protected readonly liveVoiceRuns = new Map<string, LiveVoiceLease>();

  override async revokeBrowserSessions(): Promise<void> {
    this.browserRevocation += 1;
    await Promise.all([super.revokeBrowserSessions(), this.liveVoice?.close(true, 'Please sign in again.')]);
  }

  override async onActivityExpired(): Promise<void> {
    for (const [voiceId, lease] of this.liveVoiceRuns) {
      if (!lease.epoch) continue;
      try { await this.assertLiveVoiceLease(voiceId, lease); }
      catch { continue; }
      this.renewActivityTimeout();
      return;
    }
    await super.onActivityExpired();
  }

  protected override runtimeEpochClosed(epoch: string | undefined): void {
    if (!epoch) return;
    for (const [voiceId, lease] of this.liveVoiceRuns) {
      if (lease.epoch !== epoch) continue;
      this.retireLiveVoice(voiceId, lease);
      if (this.liveVoice) this.ctx.waitUntil(this.liveVoice.close(false, 'Your workspace restarted. Start voice again.'));
    }
  }

  protected override async liveVoiceRequest(request: Request, sessionHash: string, workspaceGrantHash: string): Promise<Response> {
    const url = new URL(request.url);
    if (url.search || request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('A WebSocket connection is required', { status: 426 });
    }
    if (this.liveVoice || this.liveVoiceNegotiating) return new Response('Another live voice session is active', { status: 409 });
    this.liveVoiceNegotiating = true;
    const revocation = this.browserRevocation;
    try {
      const workspace = await this.record();
      if (!liveVoiceEnabled(this.env, workspace.organisation_id)) return new Response('Live voice is unavailable', { status: 404 });
      if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is stopping', { status: 409 });
      if (!await this.browserAuthorised(sessionHash, workspaceGrantHash)) return new Response('Session expired', { status: 401 });
      if (revocation !== this.browserRevocation || this.stopping || this.deleting || this.maintenanceOperations) {
        return new Response('Workspace connection expired', { status: 401 });
      }
      const connectionLifetime = new AbortController();
      const grant = async () => await this.browserAuthorised(sessionHash, workspaceGrantHash)
        && revocation === this.browserRevocation && !connectionLifetime.signal.aborted;
      let voiceId: string | undefined;
      const authorised = async () => {
        if (!voiceId) return grant();
        const lease = this.liveVoiceRuns.get(voiceId);
        if (!lease) return grant();
        try { await this.assertLiveVoiceLease(voiceId, lease); return true; }
        catch { return false; }
      };
      const runtime: LiveVoiceRuntime = {
        start: input => { voiceId = input.voiceId; return this.startLiveVoiceRun(input, grant); },
        turn: input => this.liveVoiceRuntimeRequest('turn', input),
        end: input => this.liveVoiceRuntimeRequest('end', input), stop: input => this.liveVoiceRuntimeRequest('stop', input).then(() => undefined),
      };
      const connection = new LiveVoiceConnection({ env: this.env, runtime, authorised,
        onClosed: () => {
          connectionLifetime.abort();
          if (voiceId) this.retireLiveVoice(voiceId, this.liveVoiceRuns.get(voiceId));
          if (this.liveVoice === connection) this.liveVoice = undefined;
        } });
      this.liveVoice = connection;
      return connection.response;
    } finally { this.liveVoiceNegotiating = false; }
  }
  private async startLiveVoiceRun(input: {
    voiceId: string; workspaceId: string; organisationId: string; sourceSessionId?: string;
  }, authorised: () => Promise<boolean>): Promise<void> {
    if (!isLiveVoiceIdentity(input.voiceId) || this.liveVoiceRuns.has(input.voiceId)) {
      throw new Error('Invalid live voice identity');
    }
    const workspace = await this.record();
    if (input.workspaceId !== workspace.id || input.organisationId !== workspace.organisation_id) throw new Error('This voice session belongs to another workspace');
    if (!await authorised()) throw new Error('Live voice authority expired');
    if (input.sourceSessionId !== undefined) {
      const source = this.store.session(input.sourceSessionId);
      if (!source || source.header.origin === 'subagent') throw new Error('The selected conversation is unavailable');
    }
    if (!await reserveLiveVoiceAdmission(this.ctx.storage)) throw new Error('The daily live voice pilot limit has been reached');
    const lease: LiveVoiceLease = {
      ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
      authorised, lifetime: new AbortController(),
    };
    this.liveVoiceRuns.set(input.voiceId, lease);
    try { await this.liveVoiceRuntimeRequest('start', input); }
    catch (error) {
      await this.liveVoiceRuntimeRequest('stop', input).catch(() => undefined);
      this.retireLiveVoice(input.voiceId, lease);
      throw error;
    }
  }
  private async liveVoiceRuntimeRequest<T>(operation: 'start' | 'turn' | 'end' | 'stop', input: Record<string, unknown>): Promise<T> {
    const voiceId = z.string().refine(isLiveVoiceIdentity).parse(input.voiceId);
    const lease = this.liveVoiceRuns.get(voiceId);
    if (!lease) throw new Error('Live voice session is unavailable');
    const stopping = operation === 'stop';
    if (stopping) lease.lifetime.abort();
    try {
      if (this.stopping || this.deleting || this.maintenanceOperations) throw new Error('Workspace is stopping');
      if (operation === 'start') {
        await this.assertLiveVoiceLease(voiceId, lease);
        await this.launch();
        lease.epoch = await this.ctx.storage.get<string>('epoch');
      }
      const timeout = AbortSignal.timeout(requestTimeoutSeconds[operation] * 1_000);
      const signal = stopping ? timeout : AbortSignal.any([timeout, lease.lifetime.signal]);
      if (!stopping) await this.assertLiveVoiceLease(voiceId, lease);
      const epoch = stopping ? await this.ctx.storage.get<string>('epoch') : lease.epoch;
      if (!lease.epoch || lease.epoch !== epoch || this.stopping || this.deleting || this.maintenanceOperations) {
        throw new Error('Live voice runtime expired');
      }
      const response = await this.checkpointRuntime(`http://container/__office/live-voice/${operation}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Live voice runtime request failed');
      }
      let value: T;
      try {
        value = JSON.parse(new TextDecoder().decode(await boundedBody(response, 64 * 1024))) as T;
      } catch (error) {
        await response.body?.cancel().catch(() => undefined);
        throw error;
      }
      if (!stopping) await this.assertLiveVoiceLease(voiceId, lease);
      if (operation === 'end' && z.looseObject({ draining: z.boolean() }).parse(value).draining === false) {
        this.retireLiveVoice(voiceId, lease);
      }
      return value;
    } finally {
      if (stopping) this.retireLiveVoice(voiceId, lease);
    }
  }
  private retireLiveVoice(voiceId: string, lease: LiveVoiceLease | undefined): void {
    if (lease && this.liveVoiceRuns.get(voiceId) === lease) {
      lease.lifetime.abort();
      this.liveVoiceRuns.delete(voiceId);
    }
  }
  protected async assertLiveVoiceLease(
    voiceId: string, expected = this.liveVoiceRuns.get(voiceId),
  ): Promise<LiveVoiceLease> {
    if (!expected || this.liveVoiceRuns.get(voiceId) !== expected || expected.lifetime.signal.aborted || !await expected.authorised()) {
      throw new Error('Live voice authority expired');
    }
    const epoch = expected.epoch === undefined ? undefined : await this.ctx.storage.get<string>('epoch');
    if (this.liveVoiceRuns.get(voiceId) !== expected || expected.lifetime.signal.aborted
      || this.stopping || this.deleting || this.maintenanceOperations || epoch !== expected.epoch) {
      throw new Error('Live voice authority expired');
    }
    if (expected.sourceSessionId) {
      const source = this.store.session(expected.sourceSessionId);
      if (!source || source.header.origin === 'subagent') throw new Error('The selected conversation is unavailable');
    }
    return expected;
  }
  protected async liveVoiceToolResponse(voiceId: string, lease: LiveVoiceLease, response: Promise<Response>): Promise<Response> {
    const value = await response;
    try { await this.assertLiveVoiceLease(voiceId, lease); }
    catch { await value.body?.cancel(); return new Response('Live voice authority expired', { status: 403 }); }
    return value;
  }
  override async activePropertySessionContext(claimedSessionId: string): Promise<PropertySessionBinding | null> {
    const voice = this.liveVoiceRuns.get(claimedSessionId);
    if (!voice) {
      if (isLiveVoiceIdentity(claimedSessionId)) throw new Error('Live voice session is unavailable');
      return super.activePropertySessionContext(claimedSessionId);
    }
    await this.assertLiveVoiceLease(claimedSessionId, voice);
    return voice.sourceSessionId ? this.store.sessionBinding(voice.sourceSessionId) : null;
  }
}
