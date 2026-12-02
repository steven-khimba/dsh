import { z } from 'zod';
import { LiveVoiceConnection, liveVoiceEnabled, reserveLiveVoiceAdmission, type LiveVoiceRuntime } from './live-voice.js';
import { nativeVoiceAIAllowed } from './native-ai.js';
import { nativeError } from './native-errors.js';
import { isNativeLiveVoiceRequest, nativeLiveVoiceAuthority, nativeLiveVoiceConsentRequired } from './native-live-voice.js';
import { nativeWorkspaceAccessActive, submitThroughPromptBridge } from './native-prompt.js';
import { boundedBody } from './security.js';
import type { PropertySessionBinding } from './workspace-store.js';
import { WorkspaceRuntime } from './workspace-runtime.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import type { LiveVoiceTranscriptSink } from './live-voice-transcript-capture.js';
import {
  createWorkspaceLiveVoiceTranscript, LIVE_VOICE_TRANSCRIPT_ABANDONED_MS,
  legacyLiveVoiceTranscriptRecoveries, recoverLiveVoiceTranscript,
} from './live-voice-transcript-store.js';
import { workspaceProgress } from './live-voice-workspace-updates.js';
import { submitVoiceValuationAnswer } from './live-voice-valuation-answer.js';
import { readVoiceValuationJob, reserveVoiceValuation, valuationPrompt, voiceValuationIntake, type VoiceValuationAnswer, type VoiceValuationIntake, type VoiceValuationJob } from './live-voice-valuation-job.js';
import { readVoiceChatHistory, type VoiceChatHistoryRequest } from './live-voice-chat-history.js';
import {
  failReservedVoiceWork, findRecentReservedVoiceWork, genericVoiceWorkPrompt, hasAdmittedVoiceWorkEvent,
  markReservedVoiceWorkAdmitted, readReservedVoiceWork, readVoiceWorkJob, reserveVoiceWork, submitBrowserVoiceWork,
  voiceWorkIdentity,
  type VoiceWorkJob,
} from './live-voice-work-job.js';
import {
  prepareVoiceWorkAdmissionAttempts, reconcileVoiceWorkAdmissionAttempts, sameVoiceWorkAdmission,
  voiceWorkAdmission, voiceWorkAdmissionCallback, voiceWorkAdmissions,
  type VoiceWorkAdmission, type VoiceWorkDisposition,
} from './live-voice-work-admission.js';
import {
  liveVoiceExpectedReleaseHeader, liveVoiceOwnerAccepts, liveVoiceReleaseHeaders, liveVoiceReleaseId,
  liveVoiceRetryAfterSeconds, logLiveVoiceReleaseMismatch,
} from './live-voice-admission.js';

interface VoiceValuationLaunch {
  intake: VoiceValuationIntake;
  launch: Promise<VoiceValuationJob>;
  conversationId?: string;
}

const transcriptRecoveryIntent = z.strictObject({
  sessionId: z.string().regex(/^voice-transcript-[0-9a-f-]{36}$/u),
  notBefore: z.number().int().nonnegative(),
  urgency: z.enum(['abandoned', 'failed']),
});
// Keep the primary page readable by the preceding release, whose parser accepts
// at most eight rows. Overflow survives a rollback and is merged on re-upgrade.
const transcriptRecoveryPrimary = z.array(transcriptRecoveryIntent).max(8);
const transcriptRecoveryIntents = z.array(transcriptRecoveryIntent).max(1_024);
const transcriptRecoveryOverflow = transcriptRecoveryIntents;
type TranscriptRecoveryIntent = z.infer<typeof transcriptRecoveryIntent>;
const transcriptRecoveryCallback = 'recoverLiveVoiceTranscripts';
const transcriptRecoveryRetrySeconds = 60;
const transcriptRecoveryBatchSize = 8;

export interface LiveVoiceLease {
  sourceSessionId?: string;
  authorised(): Promise<boolean>;
  lifetime: AbortController;
  epoch?: string;
  runtimeReady?: true;
  runtimeStart?: Promise<void>;
  valuations?: Map<string, VoiceValuationLaunch>;
  work?: Map<string, VoiceWorkJob>;
  history?: { recentMatchId?: string; allowedConversationIds: Set<string> };
  startInput: {
    voiceId: string;
    workspaceId: string;
    organisationId: string;
    sourceSessionId?: string;
  };
}

const requestTimeoutSeconds = { start: 65, turn: 600, progress: 3, end: 30, stop: 30 } as const;

type LiveVoiceAuthority = { kind: 'browser'; sessionHash: string; workspaceGrantHash: string }
  | { kind: 'ios'; workspaceId: string; sessionHash: string; accessHash: string };

export abstract class WorkspaceVoiceRuntime extends WorkspaceRuntime {
  protected static readonly liveVoiceTranscriptRecoveryKey = 'liveVoiceTranscriptRecovery';
  private static readonly liveVoiceTranscriptRecoveryOverflowKey = 'liveVoiceTranscriptRecoveryOverflowV1';
  private static readonly liveVoiceWorkAdmissionKey = 'liveVoiceWorkAdmissionsV1';
  private liveVoice?: LiveVoiceConnection;
  private liveVoiceNativeSession?: { hash: string; revoked: boolean };
  private liveVoiceNegotiating = false;
  private browserRevocation = 0;
  private readonly liveVoiceTranscripts = new Set<LiveVoiceTranscriptSink>();
  private liveVoiceTranscriptRecoveryQueue: Promise<void> = Promise.resolve();
  private liveVoiceTranscriptCompatibilityBootstrapped = false;
  private liveVoiceWorkAdmissionQueue: Promise<void> = Promise.resolve();
  private readonly liveVoiceWorkAdmissionsInFlight = new Set<string>();
  private liveVoiceReservationQueue: Promise<void> = Promise.resolve();
  protected readonly liveVoiceRuns = new Map<string, LiveVoiceLease>();

  protected get hasLiveVoiceActivity(): boolean {
    return this.liveVoiceNegotiating || this.liveVoiceRuns.size !== 0 || this.liveVoiceTranscripts.size !== 0;
  }

  protected appendWorkspaceSessionEvents(conversationId: string, body: unknown) {
    const result = this.store.append(conversationId, body);
    if (this.liveVoice && Array.isArray(body) && body.some((event: unknown) => {
      if (typeof event !== 'object' || event === null || !('type' in event)) return false;
      return event.type === 'tool/result' || event.type === 'tool/ptc-dispatch' || event.type === 'turn/end';
    })) this.liveVoice.valuationActivity(conversationId);
    return result;
  }

  private createLiveVoiceTranscript(_voiceId: string): LiveVoiceTranscriptSink {
    const available = () => !this.stopping && !this.deleting && !this.maintenanceOperations;
    return createWorkspaceLiveVoiceTranscript({ store: this.store, available, admit: async () => { await this.record(); },
      prepareArchive: async sessionId => { await this.prepareTrace(sessionId); await this.scheduleTraceDrain(); },
      scheduleArchive: async () => { await this.scheduleTraceDrain(); },
      armRecovery: (sessionId, urgency) => this.armLiveVoiceTranscriptRecovery(sessionId, urgency),
      disarmRecovery: sessionId => this.disarmLiveVoiceTranscriptRecovery(sessionId),
    });
  }

  private serialiseLiveVoiceTranscriptRecovery(operation: () => Promise<void>): Promise<void> {
    const result = this.liveVoiceTranscriptRecoveryQueue.then(operation);
    this.liveVoiceTranscriptRecoveryQueue = result.catch(() => undefined);
    return result;
  }

  private readLiveVoiceTranscriptRecoveryIntents(primary: unknown, overflow?: unknown): TranscriptRecoveryIntent[] {
    // Accept the short-lived unpaged shape during forward migration, then write
    // it back as an old-readable primary page plus overflow.
    const first = transcriptRecoveryIntents.safeParse(primary);
    const rest = transcriptRecoveryOverflow.safeParse(overflow);
    if (!first.success && primary !== undefined) console.warn('live_voice_transcript_status', { status: 'recovery_intent_invalid' });
    if (!rest.success && overflow !== undefined) console.warn('live_voice_transcript_status', { status: 'recovery_overflow_invalid' });
    const bySession = new Map<string, TranscriptRecoveryIntent>();
    for (const intent of [...(first.success ? first.data : []), ...(rest.success ? rest.data : [])]) {
      const existing = bySession.get(intent.sessionId);
      if (!existing) bySession.set(intent.sessionId, intent);
      else bySession.set(intent.sessionId, {
        sessionId: intent.sessionId,
        urgency: existing.urgency === 'failed' || intent.urgency === 'failed' ? 'failed' : 'abandoned',
        notBefore: Math.min(existing.notBefore, intent.notBefore),
      });
    }
    return [...bySession.values()].sort((left, right) => left.notBefore - right.notBefore
      || left.sessionId.localeCompare(right.sessionId));
  }

  private async storedLiveVoiceTranscriptRecoveryIntents(): Promise<TranscriptRecoveryIntent[]> {
    const [primary, overflow] = await Promise.all([
      this.ctx.storage.get(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryKey),
      this.ctx.storage.get(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryOverflowKey),
    ]);
    return this.readLiveVoiceTranscriptRecoveryIntents(primary, overflow);
  }

  private async persistLiveVoiceTranscriptRecoveryIntents(intents: readonly TranscriptRecoveryIntent[]): Promise<void> {
    const parsed = transcriptRecoveryIntents.parse(intents);
    const primary = transcriptRecoveryPrimary.parse(parsed.slice(0, 8));
    await this.ctx.storage.transaction(async tx => {
      if (parsed.length) {
        // The new journal is authoritative. The old release ignores it and sees
        // its compatible eight-row projection. Commit both views atomically so
        // promotion from the journal cannot be lost between page writes.
        await tx.put(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryOverflowKey, parsed);
        await tx.put(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryKey, primary);
      } else {
        await tx.delete(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryKey);
        await tx.delete(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryOverflowKey);
      }
    });
  }

  private async ensureLiveVoiceTranscriptRecoverySchedule(intents: readonly TranscriptRecoveryIntent[]): Promise<void> {
    const pending = await this.listSchedules(transcriptRecoveryCallback);
    if (!intents.length) {
      if (pending.length) this.deleteSchedules(transcriptRecoveryCallback);
      return;
    }
    const notBefore = Math.min(...intents.map(intent => intent.notBefore));
    const scheduledAt = pending[0]?.time === undefined ? undefined : pending[0].time * 1_000;
    if (pending.length === 1 && scheduledAt !== undefined && Math.abs(scheduledAt - notBefore) < 1_000) {
      const alarm = typeof this.ctx.storage.getAlarm === 'function' ? await this.ctx.storage.getAlarm() : null;
      if (alarm === null || alarm > scheduledAt) await this.scheduleNextAlarm();
      return;
    }
    if (pending.length) this.deleteSchedules(transcriptRecoveryCallback);
    await this.schedule(Math.max(1, Math.ceil((notBefore - Date.now()) / 1_000)), transcriptRecoveryCallback);
  }

  private async maintainLiveVoiceTranscriptRecoverySchedule(intents: readonly TranscriptRecoveryIntent[]): Promise<void> {
    try { await this.ensureLiveVoiceTranscriptRecoverySchedule(intents); }
    catch {
      console.warn('live_voice_transcript_status', { status: 'recovery_schedule_failed' });
      if (!intents.length || typeof this.ctx.storage.setAlarm !== 'function') return;
      const watchdog = Date.now() + transcriptRecoveryRetrySeconds * 1_000;
      const alarm = typeof this.ctx.storage.getAlarm === 'function' ? await this.ctx.storage.getAlarm() : null;
      if (alarm === null || alarm > watchdog) await this.ctx.storage.setAlarm(watchdog);
    }
  }

  private armLiveVoiceTranscriptRecovery(sessionId: string, urgency: 'abandoned' | 'failed'): Promise<void> {
    return this.serialiseLiveVoiceTranscriptRecovery(async () => {
      if (this.deleting || this.deletionCleanup) return;
      const current = await this.storedLiveVoiceTranscriptRecoveryIntents();
      const notBefore = Date.now() + (urgency === 'failed'
        ? transcriptRecoveryRetrySeconds * 1_000 : LIVE_VOICE_TRANSCRIPT_ABANDONED_MS);
      const existing = current.find(intent => intent.sessionId === sessionId);
      const next = existing
        ? current.map(intent => intent.sessionId === sessionId
          ? { sessionId, urgency: urgency === 'failed' ? 'failed' as const : intent.urgency, notBefore: Math.min(intent.notBefore, notBefore) }
          : intent)
        : [...current, transcriptRecoveryIntent.parse({ sessionId, urgency, notBefore })];
      // Reject a new capture if its recovery owner cannot be represented; never
      // silently evict another capture's durable intent.
      const persisted = transcriptRecoveryIntents.parse(next.sort((left, right) => left.notBefore - right.notBefore
        || left.sessionId.localeCompare(right.sessionId)));
      await this.persistLiveVoiceTranscriptRecoveryIntents(persisted);
      await this.maintainLiveVoiceTranscriptRecoverySchedule(persisted);
    });
  }

  private disarmLiveVoiceTranscriptRecovery(sessionId: string): Promise<void> {
    return this.serialiseLiveVoiceTranscriptRecovery(async () => {
      const current = await this.storedLiveVoiceTranscriptRecoveryIntents();
      const next = current.filter(intent => intent.sessionId !== sessionId);
      if (next.length === current.length) return;
      await this.persistLiveVoiceTranscriptRecoveryIntents(next);
      await this.maintainLiveVoiceTranscriptRecoverySchedule(next);
    });
  }

  /** Durable callback for failed terminal writes and abandoned opted-in captures. */
  async recoverLiveVoiceTranscripts(): Promise<void> {
    return this.serialiseLiveVoiceTranscriptRecovery(async () => {
      this.deleteSchedules(transcriptRecoveryCallback);
      const [deleted, deletionPending, primary, overflow] = await Promise.all([
        this.ctx.storage.get('deleted'), this.ctx.storage.get('deletionPending'),
        this.ctx.storage.get(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryKey),
        this.ctx.storage.get(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryOverflowKey),
      ]);
      if (deleted || deletionPending || this.deleting || this.deletionCleanup) {
        await Promise.all([
          this.ctx.storage.delete(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryKey),
          this.ctx.storage.delete(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryOverflowKey),
        ]);
        return;
      }
      const now = Date.now();
      const remaining: TranscriptRecoveryIntent[] = [];
      let attempted = 0;
      for (const intent of this.readLiveVoiceTranscriptRecoveryIntents(primary, overflow)) {
        if (intent.notBefore > now) { remaining.push(intent); continue; }
        if ([...this.liveVoiceTranscripts].some(sink => sink.sessionId === intent.sessionId)) {
          remaining.push({ ...intent, notBefore: now + transcriptRecoveryRetrySeconds * 1_000 });
          continue;
        }
        if (attempted >= transcriptRecoveryBatchSize) { remaining.push(intent); continue; }
        attempted += 1;
        const session = this.store.session(intent.sessionId);
        if (!session) continue;
        if (session.eventCount === 0) {
          try { await this.prepareTrace(intent.sessionId); }
          catch {
            remaining.push({ ...intent, urgency: 'failed', notBefore: now + transcriptRecoveryRetrySeconds * 1_000 });
            continue;
          }
        }
        const outcome = recoverLiveVoiceTranscript(this.store, intent.sessionId, { now, minimumAgeMs: 0 });
        if (outcome === 'recovered' || outcome === 'terminal') {
          try { await this.scheduleTraceDrain(); }
          catch {
            remaining.push({ ...intent, urgency: 'failed', notBefore: now + transcriptRecoveryRetrySeconds * 1_000 });
          }
          continue;
        }
        if (outcome === 'failed' || outcome === 'too_young') {
          remaining.push({ ...intent, notBefore: now + transcriptRecoveryRetrySeconds * 1_000 });
        }
      }
      await this.persistLiveVoiceTranscriptRecoveryIntents(remaining);
      await this.maintainLiveVoiceTranscriptRecoverySchedule(remaining);
    });
  }

  protected clearLiveVoiceTranscriptRecovery(): Promise<void> {
    return this.serialiseLiveVoiceTranscriptRecovery(async () => {
      this.deleteSchedules(transcriptRecoveryCallback);
      await Promise.all([
        this.ctx.storage.delete(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryKey),
        this.ctx.storage.delete(WorkspaceVoiceRuntime.liveVoiceTranscriptRecoveryOverflowKey),
      ]);
    });
  }

  private serialiseLiveVoiceWorkAdmissions<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.liveVoiceWorkAdmissionQueue.then(operation);
    this.liveVoiceWorkAdmissionQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private serialiseLiveVoiceReservation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.liveVoiceReservationQueue.then(operation, operation);
    this.liveVoiceReservationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async storedLiveVoiceWorkAdmissions(): Promise<VoiceWorkAdmission[]> {
    const raw = await this.ctx.storage.get(WorkspaceVoiceRuntime.liveVoiceWorkAdmissionKey);
    const parsed = voiceWorkAdmissions.safeParse(raw ?? []);
    if (!parsed.success) {
      console.warn('live_voice_work_status', { status: 'admission_journal_invalid' });
      return [];
    }
    return parsed.data;
  }

  private async persistLiveVoiceWorkAdmissions(intents: readonly VoiceWorkAdmission[]): Promise<void> {
    const parsed = voiceWorkAdmissions.parse(intents);
    if (parsed.length) await this.ctx.storage.put(WorkspaceVoiceRuntime.liveVoiceWorkAdmissionKey, parsed);
    else await this.ctx.storage.delete(WorkspaceVoiceRuntime.liveVoiceWorkAdmissionKey);
  }

  private async maintainLiveVoiceWorkAdmissionSchedule(intents: readonly VoiceWorkAdmission[]): Promise<void> {
    const scheduled = await this.listSchedules(voiceWorkAdmissionCallback);
    if (!intents.length) {
      if (scheduled.length) this.deleteSchedules(voiceWorkAdmissionCallback);
      return;
    }
    const notBefore = Math.min(...intents.map(intent => intent.notBefore));
    const scheduledAt = scheduled[0]?.time === undefined ? undefined : scheduled[0].time * 1_000;
    if (scheduled.length === 1 && scheduledAt !== undefined && Math.abs(scheduledAt - notBefore) < 1_000) return;
    if (scheduled.length) this.deleteSchedules(voiceWorkAdmissionCallback);
    await this.schedule(Math.max(1, Math.ceil((notBefore - Date.now()) / 1_000)), voiceWorkAdmissionCallback);
  }

  private armLiveVoiceWorkAdmission(intent: VoiceWorkAdmission): Promise<void> {
    return this.serialiseLiveVoiceWorkAdmissions(async () => {
      if (this.deleting || this.deletionCleanup) throw new Error('Workspace is being deleted');
      const current = await this.storedLiveVoiceWorkAdmissions();
      const existing = current.find(row => row.conversationId === intent.conversationId);
      if (existing && !sameVoiceWorkAdmission(existing, intent)) {
        throw new Error('Voice work admission identity conflict');
      }
      const next = existing ? current : [...current, voiceWorkAdmission.parse(intent)];
      await this.persistLiveVoiceWorkAdmissions(next);
      await this.maintainLiveVoiceWorkAdmissionSchedule(next);
    });
  }

  private disarmLiveVoiceWorkAdmission(conversationId: string): Promise<void> {
    return this.serialiseLiveVoiceWorkAdmissions(async () => {
      const current = await this.storedLiveVoiceWorkAdmissions();
      const next = current.filter(intent => intent.conversationId !== conversationId);
      if (next.length === current.length) return;
      await this.persistLiveVoiceWorkAdmissions(next);
      await this.maintainLiveVoiceWorkAdmissionSchedule(next);
    });
  }

  protected cancelLiveVoiceWorkAdmission(conversationId: string): Promise<void> {
    return this.disarmLiveVoiceWorkAdmission(conversationId);
  }

  private liveVoiceWorkAdmissionExists(conversationId: string): Promise<boolean> {
    return this.serialiseLiveVoiceWorkAdmissions(async () =>
      (await this.storedLiveVoiceWorkAdmissions()).some(intent => intent.conversationId === conversationId));
  }

  private liveVoiceWorkAdmissionCurrent(intent: VoiceWorkAdmission): Promise<boolean> {
    return this.serialiseLiveVoiceWorkAdmissions(async () =>
      (await this.storedLiveVoiceWorkAdmissions()).some(saved => sameVoiceWorkAdmission(saved, intent)));
  }

  private async submitReservedVoiceWork(intent: VoiceWorkAdmission): Promise<VoiceWorkDisposition> {
    const reservation = readReservedVoiceWork(this.store, intent.conversationId);
    if (!reservation) return this.store.sessionWasDeleted(intent.conversationId) || intent.attempts >= 20 ? 'discard' : 'retry';
    if (reservation.requestId !== intent.requestId) return 'discard';
    const authorised = async () => await this.liveVoiceWorkAdmissionCurrent(intent) && (intent.kind === 'ios'
      ? await this.nativeWorkspaceAuthorised(intent.sessionHash)
      : await this.browserAuthorised(intent.sessionHash, intent.workspaceGrantHash));
    if (!await authorised()) return 'discard';
    const authority = intent.kind === 'ios'
      ? { kind: 'ios' as const, sessionHash: intent.sessionHash }
      : { kind: 'browser' as const, sessionHash: intent.sessionHash, workspaceGrantHash: intent.workspaceGrantHash };
    if (reservation.kind === 'workspace') {
      const policy = await this.proxyWithAuthority(
        new Request('http://office.internal/__office/voice-draft-policy'), authority,
      ).catch(() => undefined);
      if (!policy) return 'retry';
      const status = policy.status;
      await policy.body?.cancel();
      if (status === 401 || status === 403) return 'discard';
      if (status !== 204) return 'retry';
    }
    if (reservation.kind === 'valuation' && intent.kind !== 'ios') return 'discard';
    const response = await (intent.kind === 'ios'
      ? submitThroughPromptBridge(this, {
        requestId: reservation.requestId,
        conversationId: reservation.conversationId,
        mode: 'queue',
        text: reservation.prompt,
        expectedWorkspaceId: (await this.record()).id,
      }, authorised, request => this.proxyWithAuthority(request, authority))
      : submitBrowserVoiceWork(reservation, async request => await this.liveVoiceWorkAdmissionCurrent(intent)
        ? this.proxyWithAuthority(request, authority) : new Response('Voice work was cancelled', { status: 409 })))
      .catch(() => undefined);
    if (!response) return 'retry';
    const status = response.status;
    await response.body?.cancel();
    if (response.ok) {
      markReservedVoiceWorkAdmitted(this.store, intent.conversationId, intent.requestId);
      return 'complete';
    }
    return status === 401 || status === 403 || status === 404 || status === 409 ? 'discard' : 'retry';
  }

  /** Durable callback that admits a saved voice request after a cold runtime is ready. */
  async recoverLiveVoiceWorkAdmissions(): Promise<void> {
    let selected: VoiceWorkAdmission[] = [];
    await this.serialiseLiveVoiceWorkAdmissions(async () => {
      this.deleteSchedules(voiceWorkAdmissionCallback);
      if (this.deleting || this.deletionCleanup) {
        await this.ctx.storage.delete(WorkspaceVoiceRuntime.liveVoiceWorkAdmissionKey);
        return;
      }
      const now = Date.now();
      const current = await this.storedLiveVoiceWorkAdmissions();
      const prepared = prepareVoiceWorkAdmissionAttempts(current, this.liveVoiceWorkAdmissionsInFlight, now);
      selected = prepared.selected;
      // Persist and arm the next retry before crossing the cold runtime boundary.
      // If this isolate is replaced while launch is pending, the accepted saved
      // request still has an independent wake-up owner.
      await this.persistLiveVoiceWorkAdmissions(prepared.watchdog);
      await this.maintainLiveVoiceWorkAdmissionSchedule(prepared.watchdog);
      for (const intent of selected) this.liveVoiceWorkAdmissionsInFlight.add(intent.conversationId);
    });
    if (!selected.length) return;
    const results = await Promise.all(selected.map(async intent => ({ intent, disposition: intent.attempts >= 20
      ? 'discard' as const : await this.submitReservedVoiceWork(intent).catch(() => 'retry' as const) })));
    try {
      await this.serialiseLiveVoiceWorkAdmissions(async () => {
        const current = await this.storedLiveVoiceWorkAdmissions();
        const resolved = new Map(results.map(result => [result.intent.conversationId, result]));
        const { remaining, discarded } = reconcileVoiceWorkAdmissionAttempts(current, resolved);
        for (const intent of discarded) failReservedVoiceWork(this.store, intent.conversationId, intent.requestId);
        await this.persistLiveVoiceWorkAdmissions(remaining);
        await this.maintainLiveVoiceWorkAdmissionSchedule(remaining);
      });
    } finally {
      for (const intent of selected) this.liveVoiceWorkAdmissionsInFlight.delete(intent.conversationId);
    }
  }

  private bootstrapLiveVoiceWorkAdmissions(): Promise<void> {
    return this.serialiseLiveVoiceWorkAdmissions(async () => {
      const intents = await this.storedLiveVoiceWorkAdmissions();
      await this.maintainLiveVoiceWorkAdmissionSchedule(intents);
    });
  }

  protected clearLiveVoiceWorkAdmissions(): Promise<void> {
    return this.serialiseLiveVoiceWorkAdmissions(async () => {
      this.deleteSchedules(voiceWorkAdmissionCallback);
      await this.ctx.storage.delete(WorkspaceVoiceRuntime.liveVoiceWorkAdmissionKey);
    });
  }

  private bootstrapLegacyLiveVoiceTranscriptRecovery(): Promise<void> {
    return this.serialiseLiveVoiceTranscriptRecovery(async () => {
      let intents = await this.storedLiveVoiceTranscriptRecoveryIntents();
      if (!this.liveVoiceTranscriptCompatibilityBootstrapped) {
        const bySession = new Map(intents.map(intent => [intent.sessionId, intent]));
        for (const legacy of legacyLiveVoiceTranscriptRecoveries(this.store)) {
          const existing = bySession.get(legacy.sessionId);
          if (!existing) {
            bySession.set(legacy.sessionId, { ...legacy, urgency: 'abandoned' });
          } else if (legacy.notBefore < existing.notBefore) {
            bySession.set(legacy.sessionId, { ...existing, notBefore: legacy.notBefore });
          }
        }
        intents = transcriptRecoveryIntents.parse([...bySession.values()].sort((left, right) => left.notBefore - right.notBefore
          || left.sessionId.localeCompare(right.sessionId)));
        await this.persistLiveVoiceTranscriptRecoveryIntents(intents);
        // Code replacement creates a fresh object instance. Scanning once per
        // instance recovers captures begun during rollback without returning a
        // full session scan to the per-request initialisation hot path.
        this.liveVoiceTranscriptCompatibilityBootstrapped = true;
      }
      await this.maintainLiveVoiceTranscriptRecoverySchedule(intents);
    });
  }

  override async initialise(id: string): Promise<void> {
    await super.initialise(id);
    await Promise.all([
      this.bootstrapLegacyLiveVoiceTranscriptRecovery(),
      this.bootstrapLiveVoiceWorkAdmissions(),
    ]);
  }

  override async alarm(alarmProps?: Parameters<WorkspaceRuntime['alarm']>[0]): Promise<void> {
    await super.alarm(alarmProps);
    await Promise.all([
      this.bootstrapLegacyLiveVoiceTranscriptRecovery(),
      this.bootstrapLiveVoiceWorkAdmissions(),
    ]);
  }

  override async revokeBrowserSessions(includeNativeVoice = false): Promise<void> {
    this.browserRevocation += 1;
    if (includeNativeVoice && this.liveVoiceNativeSession) this.liveVoiceNativeSession.revoked = true;
    const message = this.liveVoiceNativeSession ? 'Your workspace stopped.' : 'Please sign in again.';
    const connection = includeNativeVoice || !this.liveVoiceNativeSession ? this.liveVoice : undefined;
    await Promise.all([super.revokeBrowserSessions(), connection?.close(true, message)]);
  }

  revokeNativeLiveVoice(sessionHash: string): void {
    const session = this.liveVoiceNativeSession;
    if (session?.hash !== sessionHash) return;
    session.revoked = true;
    if (this.liveVoice) this.ctx.waitUntil(this.liveVoice.close(true, 'Your workspace session ended.'));
  }

  override async onActivityExpired(): Promise<void> {
    for (const [voiceId, lease] of this.liveVoiceRuns) {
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
      if (this.liveVoice?.voiceId === voiceId) {
        this.ctx.waitUntil(this.liveVoice.close(false, 'Your workspace restarted. Start voice again.'));
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    if (!isNativeLiveVoiceRequest(new URL(request.url))) return super.fetch(request);
    const authority = nativeLiveVoiceAuthority(request);
    if (!authority) return nativeError(401, 'Sign in to continue');
    return this.openLiveVoice(request, { kind: 'ios', ...authority });
  }

  protected override liveVoiceRequest(request: Request, sessionHash: string, workspaceGrantHash: string): Promise<Response> {
    return this.openLiveVoice(request, { kind: 'browser', sessionHash, workspaceGrantHash });
  }

  private async nativeLiveVoiceGrant(workspaceId: string, sessionHash: string): Promise<boolean> {
    const workspace = await this.record().catch(() => null);
    return workspace?.id === workspaceId && liveVoiceEnabled(this.env, workspace.organisation_id)
      && await nativeWorkspaceAccessActive(this.env, workspace, sessionHash) && await nativeVoiceAIAllowed(this.env, workspace.user_id);
  }

  private async openLiveVoice(request: Request, authority: LiveVoiceAuthority): Promise<Response> {
    const native = authority.kind === 'ios';
    const fail = (status: number, message: string) => native ? nativeError(status, message) : new Response(message, { status });
    const releaseId = liveVoiceReleaseId(this.env);
    if (!liveVoiceOwnerAccepts(request, this.env)) {
      logLiveVoiceReleaseMismatch('owner', request.headers.get(liveVoiceExpectedReleaseHeader) ?? undefined);
      const response = native
        ? nativeError(503, 'Live voice is updating. Please retry shortly.', 'voice_updating')
        : new Response('Live voice is updating. Please retry shortly.', { status: 503 });
      response.headers.set('Retry-After', String(liveVoiceRetryAfterSeconds));
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    }
    if ((!native && new URL(request.url).search) || request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return fail(426, 'A WebSocket connection is required');
    }
    if ((this.liveVoice && !this.liveVoice.isClosed) || this.liveVoiceNegotiating) return fail(409, 'Another live voice session is active');
    this.liveVoice = undefined;
    this.liveVoiceNegotiating = true;
    const nativeSession = native ? { hash: authority.sessionHash, revoked: false } : undefined;
    this.liveVoiceNativeSession = nativeSession;
    const revocation = this.browserRevocation;
    try {
      const workspace = await this.record();
      if (native && workspace.id !== authority.workspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
      if (!liveVoiceEnabled(this.env, workspace.organisation_id)) return fail(404, 'Live voice is unavailable');
      if (this.stopping || this.deleting || this.maintenanceOperations) return fail(409, 'Workspace is stopping');
      if (native) {
        if (!await nativeWorkspaceAccessActive(this.env, workspace, authority.sessionHash, authority.accessHash)) return fail(401, 'Sign in to continue');
        if (!await nativeVoiceAIAllowed(this.env, workspace.user_id)) return nativeLiveVoiceConsentRequired();
      } else if (!await this.browserAuthorised(authority.sessionHash, authority.workspaceGrantHash)) {
        return fail(401, 'Session expired');
      }
      if ((nativeSession?.revoked ?? revocation !== this.browserRevocation) || this.stopping || this.deleting || this.maintenanceOperations) {
        return fail(401, 'Workspace connection expired');
      }
      const connectionLifetime = new AbortController();
      // A negotiated native lease follows the device session across routine
      // access-token rotation, with membership and consent checked for work.
      const grant = async () => (native
        ? await this.nativeLiveVoiceGrant(authority.workspaceId, authority.sessionHash) && !nativeSession?.revoked
        : await this.browserAuthorised(authority.sessionHash, authority.workspaceGrantHash) && revocation === this.browserRevocation)
        && !connectionLifetime.signal.aborted;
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
        turn: ({ signal, ...input }) => this.liveVoiceRuntimeRequest('turn', { ...input, intakeQuestions: true }, signal),
        chatHistory: input => this.readSavedVoiceChat(input.voiceId, input.request),
        progress: async input => workspaceProgress.parse(await this.liveVoiceRuntimeRequest('progress', input)),
        end: input => this.liveVoiceRuntimeRequest('end', input), stop: input => this.liveVoiceRuntimeRequest('stop', input).then(() => undefined),
        ...(this.env.LIVE_VOICE_SAVED_WORK === 'true' ? {
          startWork: input => this.startVoiceWork(input.voiceId, input.turnId, input.text, authority),
          workStatus: input => this.voiceWorkStatus(input.voiceId, input.conversationId),
        } : {}),
        ...(native ? {
          startValuation: input => this.startVoiceValuation(input.voiceId, input.turnId, input.intake, authority),
          valuationStatus: input => this.voiceValuationStatus(input.voiceId, input.conversationId),
          answerValuation: input => this.answerVoiceValuation(input, authority),
        } : {}),
      };
      const connection = new LiveVoiceConnection({ env: this.env, runtime, authorised,
        transcript: transcriptVoiceId => {
          const sink = this.createLiveVoiceTranscript(transcriptVoiceId);
          this.liveVoiceTranscripts.add(sink);
          let finished = false;
          let failures = 0;
          return {
            write: entry => sink.write(entry),
            finish: async result => {
              if (finished) return;
              this.liveVoiceTranscripts.add(sink);
              finished = true;
              try {
                await sink.finish(result);
                this.liveVoiceTranscripts.delete(sink);
              } catch (error) {
                finished = false;
                failures += 1;
                // Keep workspace deletion fenced during the connection's one
                // bounded retry, but do not leave a permanent busy marker if
                // persistence is unavailable after both attempts.
                if (failures >= 2) this.liveVoiceTranscripts.delete(sink);
                throw error;
              }
            },
          };
        },
        responseHeaders: liveVoiceReleaseHeaders(releaseId, native
          ? { 'X-Office-Organisation': workspace.organisation_id, 'Cache-Control': 'no-store' }
          : { 'Cache-Control': 'private, no-store' }),
        ...(native ? { nativeGreeting: true } : {}),
        onClosed: () => {
          connectionLifetime.abort();
          if (voiceId) this.retireLiveVoice(voiceId, this.liveVoiceRuns.get(voiceId));
          if (this.liveVoice === connection) {
            this.liveVoice = undefined;
            this.liveVoiceNativeSession = undefined;
          }
        } });
      this.liveVoice = connection;
      return connection.response;
    } finally {
      this.liveVoiceNegotiating = false;
      if (!this.liveVoice) this.liveVoiceNativeSession = undefined;
    }
  }
  private async readSavedVoiceChat(voiceId: string, request: VoiceChatHistoryRequest) {
    const lease = await this.assertLiveVoiceLease(voiceId);
    const history = lease.history ??= { allowedConversationIds: new Set() };
    const result = readVoiceChatHistory(this.store, request, { ...history, sourceSessionId: lease.sourceSessionId });
    if (result.status === 'found') history.recentMatchId = result.conversation.conversationId;
    const choices = result.status === 'found' ? [result.conversation] : result.status === 'multiple' ? result.candidates : [];
    for (const { conversationId } of choices) {
      history.allowedConversationIds.delete(conversationId);
      history.allowedConversationIds.add(conversationId);
    }
    while (history.allowedConversationIds.size > 24) history.allowedConversationIds.delete(history.allowedConversationIds.values().next().value!);
    if (result.status !== 'found' && request.mode !== 'conversation') delete history.recentMatchId;
    return result;
  }
  private async startVoiceValuation(
    voiceId: string, turnId: string, rawIntake: unknown, authority: Extract<LiveVoiceAuthority, { kind: 'ios' }>,
  ): Promise<VoiceValuationJob> {
    const lease = await this.assertLiveVoiceLease(voiceId);
    return this.serialiseLiveVoiceReservation(() =>
      this.startVoiceValuationLocked(voiceId, turnId, rawIntake, authority, lease));
  }

  private async startVoiceValuationLocked(
    voiceId: string,
    turnId: string,
    rawIntake: unknown,
    authority: Extract<LiveVoiceAuthority, { kind: 'ios' }>,
    lease: LiveVoiceLease,
  ): Promise<VoiceValuationJob> {
    const intake = voiceValuationIntake.parse(rawIntake);
    await this.assertLiveVoiceLease(voiceId, lease);
    const jobs = lease.valuations ??= new Map<string, VoiceValuationLaunch>();
    // Repeated confirmation with the same intake observes the same saved job.
    const key = JSON.stringify(intake);
    const existing = jobs.get(key);
    if (existing) {
      const job = await existing.launch;
      await this.assertLiveVoiceLease(voiceId, lease);
      return this.readReadyVoiceValuation(job.conversationId, voiceId, lease);
    }
    for (const candidate of findRecentReservedVoiceWork(this.store, {
      kind: 'valuation', prompt: valuationPrompt(intake),
    })) {
      const state = readVoiceValuationJob(this.store, candidate.conversationId);
      if (state.status !== 'queued' && state.status !== 'running' && state.status !== 'needs_input') continue;
      if (state.status === 'queued' && !hasAdmittedVoiceWorkEvent(
        this.store, candidate.conversationId, candidate.requestId,
      ) && !await this.liveVoiceWorkAdmissionExists(candidate.conversationId)) continue;
      const launch = Promise.resolve(state);
      jobs.set(key, { intake, launch, conversationId: candidate.conversationId });
      return state;
    }
    const identity = await voiceWorkIdentity(authority.workspaceId, voiceId, turnId, 'valuation');
    await this.armLiveVoiceWorkAdmission({
      ...identity, kind: 'ios', sessionHash: authority.sessionHash, notBefore: Date.now(), attempts: 0,
    });
    let reservation;
    try {
      reservation = await reserveVoiceValuation(
        { store: this.store, workspaceId: authority.workspaceId }, voiceId, turnId, intake,
      );
    } catch (error) {
      await this.disarmLiveVoiceWorkAdmission(identity.conversationId);
      throw error;
    }
    const launch = Promise.resolve<VoiceValuationJob>({
      conversationId: reservation.conversationId, status: 'queued',
    });
    const entry: VoiceValuationLaunch = { intake, launch };
    entry.conversationId = reservation.conversationId;
    jobs.set(key, entry);
    this.ctx.waitUntil(this.recoverLiveVoiceWorkAdmissions());
    return launch;
  }

  private async voiceValuationStatus(voiceId: string, conversationId: string): Promise<VoiceValuationJob> {
    const lease = await this.assertLiveVoiceLease(voiceId);
    if (![...(lease.valuations?.values() ?? [])].some(job => job.conversationId === conversationId)) {
      throw new Error('This call did not start that valuation');
    }
    return this.readReadyVoiceValuation(conversationId, voiceId, lease);
  }

  private async startVoiceWork(
    voiceId: string, turnId: string, text: string, authority: LiveVoiceAuthority,
  ): Promise<VoiceWorkJob> {
    const lease = await this.assertLiveVoiceLease(voiceId);
    return this.serialiseLiveVoiceReservation(() =>
      this.startVoiceWorkLocked(voiceId, turnId, text, authority, lease));
  }

  private async startVoiceWorkLocked(
    voiceId: string, turnId: string, text: string, authority: LiveVoiceAuthority, lease: LiveVoiceLease,
  ): Promise<VoiceWorkJob> {
    const prompt = genericVoiceWorkPrompt(text);
    const workspace = await this.record();
    await this.assertLiveVoiceLease(voiceId, lease);
    const jobs = lease.work ??= new Map<string, VoiceWorkJob>();
    for (const candidate of findRecentReservedVoiceWork(this.store, { kind: 'workspace', prompt })) {
      const state = readVoiceWorkJob(this.store, candidate.conversationId);
      if (state.status !== 'queued' && state.status !== 'running' && state.status !== 'needs_input') continue;
      if (state.status === 'queued' && !hasAdmittedVoiceWorkEvent(
        this.store, candidate.conversationId, candidate.requestId,
      ) && !await this.liveVoiceWorkAdmissionExists(candidate.conversationId)) continue;
      jobs.set(candidate.conversationId, state);
      return state;
    }
    const identity = await voiceWorkIdentity(workspace.id, voiceId, turnId, 'workspace');
    const existing = jobs.get(identity.conversationId);
    if (existing) return readVoiceWorkJob(this.store, existing.conversationId);
    await this.armLiveVoiceWorkAdmission(authority.kind === 'ios' ? {
      ...identity, kind: 'ios', sessionHash: authority.sessionHash, notBefore: Date.now(), attempts: 0,
    } : {
      ...identity, kind: 'browser', sessionHash: authority.sessionHash,
      workspaceGrantHash: authority.workspaceGrantHash, notBefore: Date.now(), attempts: 0,
    });
    try {
      reserveVoiceWork({ store: this.store, workspaceId: workspace.id }, {
        ...identity,
        kind: 'workspace',
        prompt,
        title: 'Reagent voice request',
      });
    } catch (error) {
      await this.disarmLiveVoiceWorkAdmission(identity.conversationId);
      throw error;
    }
    const job: VoiceWorkJob = { conversationId: identity.conversationId, status: 'queued' };
    jobs.set(identity.conversationId, job);
    this.ctx.waitUntil(this.recoverLiveVoiceWorkAdmissions());
    return job;
  }

  private async voiceWorkStatus(voiceId: string, conversationId: string): Promise<VoiceWorkJob> {
    const lease = await this.assertLiveVoiceLease(voiceId);
    if (!lease.work?.has(conversationId)) throw new Error('This call did not start that workspace work');
    return readVoiceWorkJob(this.store, conversationId);
  }

  private async answerVoiceValuation(
    input: { voiceId: string; conversationId: string; batchId: string; answers: VoiceValuationAnswer[] },
    authority: Extract<LiveVoiceAuthority, { kind: 'ios' }>,
  ): Promise<boolean> {
    const job = await this.voiceValuationStatus(input.voiceId, input.conversationId);
    if (job.status !== 'needs_input' || !job.questions) return false;
    return submitVoiceValuationAnswer(input.conversationId, input.batchId, job.questions, input.answers,
      request => this.proxyWithAuthority(request, {
        kind: 'ios', sessionHash: authority.sessionHash,
      }));
  }

  private async readReadyVoiceValuation(conversationId: string, voiceId: string, lease: LiveVoiceLease): Promise<VoiceValuationJob> {
    const job = readVoiceValuationJob(this.store, conversationId);
    if (job.status !== 'completed' || !job.referenceId) return job;
    // A reference can outlive its artifact if the caller deletes it from Chat.
    const result = await this.propertyResult(conversationId, job.referenceId, true);
    await this.assertLiveVoiceLease(voiceId, lease);
    return result.ok ? job : { conversationId, status: 'failed' };
  }

  private async startLiveVoiceRun(input: {
    voiceId: string; workspaceId: string; organisationId: string; sourceSessionId?: string;
  }, authorised: () => Promise<boolean>): Promise<void | 'daily-limit'> {
    if (!isLiveVoiceIdentity(input.voiceId) || this.liveVoiceRuns.has(input.voiceId)) {
      throw new Error('Invalid live voice identity');
    }
    const workspace = await this.record();
    if (input.workspaceId !== workspace.id || input.organisationId !== workspace.organisation_id) throw new Error('This voice session belongs to another workspace');
    if (!await authorised()) throw new Error('Live voice authority expired');
    if (input.sourceSessionId !== undefined) {
      const source = this.store.session(input.sourceSessionId);
      if (!source || source.header.origin === 'subagent' || isLiveVoiceIdentity(input.sourceSessionId)) throw new Error('The selected conversation is unavailable');
    }
    if (!await reserveLiveVoiceAdmission(this.ctx.storage)) return 'daily-limit';
    const lease: LiveVoiceLease = {
      ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
      authorised, lifetime: new AbortController(), startInput: { ...input },
    };
    this.liveVoiceRuns.set(input.voiceId, lease);
  }
  private async startLiveVoiceRuntime(voiceId: string, lease: LiveVoiceLease): Promise<void> {
    if (lease.runtimeStart) return lease.runtimeStart;
    const starting = (async () => {
      await this.assertLiveVoiceLease(voiceId, lease);
      await this.launch();
      await this.assertLiveVoiceLease(voiceId, lease);
      const epoch = await this.ctx.storage.get<string>('epoch');
      await this.assertLiveVoiceLease(voiceId, lease);
      if (!epoch) throw new Error('Live voice runtime expired');
      lease.epoch = epoch;
      await this.liveVoiceRuntimeBridge('start', lease.startInput, lease);
      lease.runtimeReady = true;
    })();
    lease.runtimeStart = starting;
    try { await starting; }
    catch (error) {
      if (lease.runtimeStart === starting) lease.runtimeStart = undefined;
      throw error;
    }
  }
  private async liveVoiceRuntimeRequest<T>(
    operation: 'turn' | 'progress' | 'end' | 'stop', input: Record<string, unknown>, callerSignal?: AbortSignal,
  ): Promise<T> {
    const voiceId = z.string().refine(isLiveVoiceIdentity).parse(input.voiceId);
    const lease = this.liveVoiceRuns.get(voiceId);
    if (!lease) throw new Error('Live voice session is unavailable');
    const stopping = operation === 'stop';
    if (stopping) lease.lifetime.abort();
    try {
      if (this.stopping || this.deleting || this.maintenanceOperations) throw new Error('Workspace is stopping');
      if (operation === 'progress' && !lease.runtimeReady) throw new Error('Workspace is starting');
      if (!lease.runtimeReady && operation === 'end') {
        const startup = lease.runtimeStart;
        this.retireLiveVoice(voiceId, lease);
        if (startup || lease.epoch) this.ctx.waitUntil((startup ?? Promise.resolve()).catch(() => undefined).then(async () => {
          if (lease.epoch) await this.liveVoiceRuntimeBridge('stop', { voiceId }, lease).catch(() => undefined);
        }));
        return { draining: false } as T;
      }
      if (!lease.epoch && stopping) {
        return undefined as T;
      }
      if (stopping && lease.runtimeStart && !lease.runtimeReady) {
        const startup = lease.runtimeStart;
        try { return await this.liveVoiceRuntimeBridge<T>('stop', input, lease); }
        catch {
          // Older runtimes can reply before a delayed start is registered.
          // Wait for that request to settle before trying cleanup again.
          await startup.catch(() => undefined);
        }
      }
      callerSignal?.throwIfAborted();
      if (operation === 'turn') await this.startLiveVoiceRuntime(voiceId, lease);
      callerSignal?.throwIfAborted();
      return await this.liveVoiceRuntimeBridge<T>(operation, input, lease, callerSignal);
    } finally {
      if (stopping) this.retireLiveVoice(voiceId, lease);
    }
  }
  private async liveVoiceRuntimeBridge<T>(
    operation: keyof typeof requestTimeoutSeconds, input: Record<string, unknown>, lease: LiveVoiceLease,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    const voiceId = z.string().refine(isLiveVoiceIdentity).parse(input.voiceId);
    const stopping = operation === 'stop';
    const timeout = AbortSignal.timeout(requestTimeoutSeconds[operation] * 1_000);
    const signal = operation === 'start' || stopping ? timeout
      : AbortSignal.any([timeout, lease.lifetime.signal, ...(callerSignal ? [callerSignal] : [])]);
    if (!stopping) await this.assertLiveVoiceLease(voiceId, lease);
    const epoch = stopping ? await this.ctx.storage.get<string>('epoch') : lease.epoch;
    if (!lease.epoch || lease.epoch !== epoch || this.stopping || this.deleting || this.maintenanceOperations) {
      throw new Error('Live voice runtime expired');
    }
    const response = await this.checkpointRuntime(`http://container/__office/live-voice/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal,
    });
    if (!response.ok) {
      if (operation === 'start') {
        console.warn('live_voice_runtime_status', { phase: 'workspace_bridge', code: `http_${response.status}` });
      }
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
