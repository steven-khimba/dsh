import { readVoiceValuationJob } from './live-voice-valuation-job.js';
import { nativeError } from './native-errors.js';
import { nativeWorkspaceAccessActive } from './native-prompt.js';
import {
  applePushConfiguration, endAppleLiveActivity, maximumValuationLiveActivities, maximumValuationLiveActivityCancellations,
  readValuationLiveActivityCancellations, readValuationLiveActivityRegistrations,
  sendAppleLiveActivity, valuationLiveActivityCancellationLifetime, valuationLiveActivityCancellationStorageKey,
  valuationLiveActivityLifetime, valuationLiveActivityRefreshInterval, valuationLiveActivityState,
  valuationLiveActivityStorageKey, type ApplePushConfiguration, type NativeValuationLiveActivityCancellation,
  type NativeValuationLiveActivityInput, type NativeValuationLiveActivityRegistration,
} from './native-valuation-live-activity.js';
import type { WorkspaceRecord } from './types.js';
import { WorkspaceVoiceRuntime } from './workspace-voice-runtime.js';
import { WorkspaceAccessRevokedError, WorkspaceUnavailableError } from './workspace-runtime-support.js';

export abstract class WorkspaceLiveActivityRuntime extends WorkspaceVoiceRuntime {
  private valuationMaintenanceQueue: Promise<void> = Promise.resolve();
  private valuationMaintenanceBootstrapped = false;

  override async initialise(id: string): Promise<void> {
    await super.initialise(id);
    if (this.valuationMaintenanceBootstrapped) return;
    const state = await this.ctx.storage.get([
      valuationLiveActivityStorageKey, valuationLiveActivityCancellationStorageKey,
    ]);
    const registrations = readValuationLiveActivityRegistrations(state.get(valuationLiveActivityStorageKey));
    const cancellations = readValuationLiveActivityCancellations(
      state.get(valuationLiveActivityCancellationStorageKey),
    );
    if (registrations.length || cancellations.length) await this.ensureValuationLiveActivityMaintenance();
    this.valuationMaintenanceBootstrapped = true;
  }

  override revokeNativeLiveVoice(sessionHash: string): void {
    super.revokeNativeLiveVoice(sessionHash);
    this.ctx.waitUntil(this.removeRevokedSessionLiveActivities(sessionHash).catch((error: unknown) => {
      console.error(JSON.stringify({
        event: 'valuation_live_activity_session_cleanup_failed',
        category: error instanceof Error ? error.name : 'Unknown',
      }));
    }));
  }

  private async removeRevokedSessionLiveActivities(sessionHash: string): Promise<void> {
    const workspace = await this.record().catch(() => null);
    if (!workspace || await nativeWorkspaceAccessActive(this.env, workspace, sessionHash)) return;
    const retired = await this.detachLiveActivities(item => item.sessionHash === sessionHash);
    await this.endDetachedLiveActivities(retired);
  }

  async registerNativeValuationLiveActivity(
    input: NativeValuationLiveActivityInput,
    conversationId: string,
    sessionHash: string,
    accessHash: string,
  ): Promise<Response> {
    if (this.deleting || this.deletionCleanup) {
      return nativeError(409, 'The valuation is unavailable', 'valuation_unavailable');
    }
    const workspace = await this.record();
    if (workspace.id !== input.expectedWorkspaceId) {
      return nativeError(409, 'Your private workspace changed', 'workspace_changed');
    }
    if (!applePushConfiguration(this.env)) return nativeError(404, 'Valuation Live Activities are unavailable');
    if (!await nativeWorkspaceAccessActive(this.env, workspace, sessionHash, accessHash)) {
      return nativeError(401, 'Sign in to continue');
    }
    if (!this.store.hasValuationCommand(conversationId)) {
      return nativeError(404, 'The valuation is unavailable', 'valuation_unavailable');
    }
    const job = readVoiceValuationJob(this.store, conversationId);
    const timestamp = Date.now();
    let unavailable = false;
    let capacityReached = false;
    await this.ctx.storage.transaction(async tx => {
      if (this.deleting || this.deletionCleanup || !this.store.hasValuationCommand(conversationId)) {
        unavailable = true;
        return;
      }
      const cancellationValue = await tx.get(valuationLiveActivityCancellationStorageKey);
      const cancellations = readValuationLiveActivityCancellations(cancellationValue);
      const activeCancellations = cancellations.filter(item => item.expiresAt > timestamp);
      const cancelled = activeCancellations.some(item => item.activityId === input.activityId
        && item.conversationId === conversationId && item.sessionHash === sessionHash);
      if (activeCancellations.length !== cancellations.length || cancellationValue !== undefined && !cancellations.length) {
        if (activeCancellations.length) {
          await tx.put(valuationLiveActivityCancellationStorageKey, activeCancellations);
        } else await tx.delete(valuationLiveActivityCancellationStorageKey);
      }
      if (cancelled) {
        unavailable = true;
        return;
      }
      const current = readValuationLiveActivityRegistrations(await tx.get(valuationLiveActivityStorageKey));
      const previous = current.find(item => item.activityId === input.activityId);
      const sameActivity = previous?.conversationId === conversationId && previous.sessionHash === sessionHash;
      const unchanged = sameActivity && previous.pushToken === input.pushToken;
      const registration: NativeValuationLiveActivityRegistration = {
        activityId: input.activityId,
        conversationId,
        pushToken: input.pushToken,
        sessionHash,
        registeredAt: previous?.registeredAt ?? timestamp,
        expiresAt: Math.min(previous?.expiresAt ?? timestamp + valuationLiveActivityLifetime,
          timestamp + valuationLiveActivityLifetime),
        ...(sameActivity && previous?.lastState ? { lastState: previous.lastState } : {}),
        ...(sameActivity && previous?.lastPublishedAt ? { lastPublishedAt: previous.lastPublishedAt } : {}),
        ...(unchanged && previous?.nextAttemptAt ? { nextAttemptAt: previous.nextAttemptAt } : {}),
        ...(unchanged && previous?.silentState ? { silentState: previous.silentState } : {}),
        ...(!unchanged && previous?.lastState ? { silentState: previous.lastState } : {}),
      };
      const retained = current.filter(item => item.activityId !== input.activityId
        && !(item.conversationId === conversationId && item.sessionHash === sessionHash));
      if (retained.length >= maximumValuationLiveActivities) {
        capacityReached = true;
        return;
      }
      await tx.put(valuationLiveActivityStorageKey, [...retained, registration]);
    });
    if (unavailable) return nativeError(409, 'The valuation is unavailable', 'valuation_unavailable');
    if (capacityReached) {
      return nativeError(429, 'Stop another valuation Live Activity before starting this one', 'live_activity_limit');
    }
    await this.ensureValuationLiveActivityMaintenance();
    return Response.json(job, { headers: { 'cache-control': 'private, no-store' } });
  }

  async unregisterNativeValuationLiveActivity(
    input: Pick<NativeValuationLiveActivityInput, 'activityId' | 'expectedWorkspaceId'>,
    conversationId: string,
    sessionHash: string,
    accessHash: string,
  ): Promise<Response> {
    const workspace = await this.record();
    if (workspace.id !== input.expectedWorkspaceId) {
      return nativeError(409, 'Your private workspace changed', 'workspace_changed');
    }
    if (!await nativeWorkspaceAccessActive(this.env, workspace, sessionHash, accessHash)) {
      return nativeError(401, 'Sign in to continue');
    }
    const timestamp = Date.now();
    await this.ctx.storage.transaction(async tx => {
      const current = readValuationLiveActivityRegistrations(await tx.get(valuationLiveActivityStorageKey));
      const retained = current.filter(item => item.activityId !== input.activityId
        || item.conversationId !== conversationId || item.sessionHash !== sessionHash);
      if (retained.length) await tx.put(valuationLiveActivityStorageKey, retained);
      else await tx.delete(valuationLiveActivityStorageKey);
      const currentCancellations = readValuationLiveActivityCancellations(
        await tx.get(valuationLiveActivityCancellationStorageKey),
      );
      const cancellation: NativeValuationLiveActivityCancellation = {
        activityId: input.activityId,
        conversationId,
        sessionHash,
        expiresAt: timestamp + valuationLiveActivityCancellationLifetime,
      };
      const retainedCancellations = currentCancellations.filter(item => item.expiresAt > timestamp
        && (item.activityId !== input.activityId || item.conversationId !== conversationId
          || item.sessionHash !== sessionHash));
      await tx.put(valuationLiveActivityCancellationStorageKey,
        [...retainedCancellations, cancellation].slice(-maximumValuationLiveActivityCancellations));
    });
    try { await this.ensureValuationLiveActivityMaintenance(); }
    catch (error) {
      this.valuationMaintenanceBootstrapped = false;
      console.error(JSON.stringify({
        event: 'valuation_live_activity_cancellation_schedule_failed',
        category: error instanceof Error ? error.name : 'Unknown',
      }));
    }
    return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
  }

  private ensureValuationLiveActivityMaintenance(delay = 1): Promise<void> {
    const reconciliation = this.valuationMaintenanceQueue.then(async () => {
      if (this.deleting || this.deletionCleanup) return;
      const pending = await this.listSchedules('maintainValuationLiveActivities');
      const first = pending[0];
      if (!first) {
        await this.schedule(delay, 'maintainValuationLiveActivities');
        return;
      }
      if (first.time * 1000 > Date.now() + (delay + 1) * 1000) {
        this.deleteSchedules('maintainValuationLiveActivities');
        await this.schedule(delay, 'maintainValuationLiveActivities');
        return;
      }
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > Math.max(first.time * 1000, Date.now())) await this.scheduleNextAlarm();
    });
    this.valuationMaintenanceQueue = reconciliation.catch(() => {});
    return reconciliation;
  }

  private sameLiveActivity(
    left: NativeValuationLiveActivityRegistration,
    right: NativeValuationLiveActivityRegistration,
  ): boolean {
    return left.activityId === right.activityId && left.conversationId === right.conversationId
      && left.pushToken === right.pushToken && left.sessionHash === right.sessionHash
      && left.registeredAt === right.registeredAt;
  }

  private async currentLiveActivity(
    expected: NativeValuationLiveActivityRegistration,
  ): Promise<NativeValuationLiveActivityRegistration | undefined> {
    const current = readValuationLiveActivityRegistrations(
      await this.ctx.storage.get(valuationLiveActivityStorageKey),
    );
    if (this.deleting || this.deletionCleanup) return undefined;
    return current.find(item => this.sameLiveActivity(item, expected));
  }

  private async mutateCurrentLiveActivity(
    expected: NativeValuationLiveActivityRegistration,
    update?: (current: NativeValuationLiveActivityRegistration) => NativeValuationLiveActivityRegistration,
  ): Promise<void> {
    await this.ctx.storage.transaction(async tx => {
      const registrations = readValuationLiveActivityRegistrations(await tx.get(valuationLiveActivityStorageKey));
      const index = registrations.findIndex(item => this.sameLiveActivity(item, expected));
      if (index < 0) return;
      if (update) registrations[index] = update(registrations[index]!);
      else registrations.splice(index, 1);
      if (registrations.length) await tx.put(valuationLiveActivityStorageKey, registrations);
      else await tx.delete(valuationLiveActivityStorageKey);
    });
  }

  protected async retireNativeValuationLiveActivities(conversationId: string): Promise<void> {
    const registrations = readValuationLiveActivityRegistrations(
      await this.ctx.storage.get(valuationLiveActivityStorageKey),
    );
    if (registrations.some(item => item.conversationId === conversationId)) {
      await this.ensureValuationLiveActivityMaintenance();
    }
  }

  protected async clearNativeValuationLiveActivities(): Promise<void> {
    this.deleteSchedules('maintainValuationLiveActivities');
    const [retired] = await Promise.all([
      this.detachLiveActivities(() => true),
      this.ctx.storage.delete(valuationLiveActivityCancellationStorageKey),
    ]);
    await this.endDetachedLiveActivities(retired);
  }

  private async detachLiveActivities(
    matches: (item: NativeValuationLiveActivityRegistration) => boolean,
  ): Promise<NativeValuationLiveActivityRegistration[]> {
    return this.ctx.storage.transaction(async tx => {
      const registrations = readValuationLiveActivityRegistrations(await tx.get(valuationLiveActivityStorageKey));
      const retired: NativeValuationLiveActivityRegistration[] = [];
      const retained = registrations.filter(item => {
        if (!matches(item)) return true;
        retired.push(item);
        return false;
      });
      if (!retained.length) await tx.delete(valuationLiveActivityStorageKey);
      else if (retired.length) await tx.put(valuationLiveActivityStorageKey, retained);
      return retired;
    });
  }

  private async endDetachedLiveActivities(
    retired: NativeValuationLiveActivityRegistration[],
    config: ApplePushConfiguration | null = applePushConfiguration(this.env),
  ): Promise<void> {
    if (!config || !retired.length) return;
    // Once detached, tokens cannot resume updates or survive a failed terminal push.
    const timestamp = Date.now();
    const results = await Promise.allSettled(retired.filter(item => item.expiresAt > timestamp)
      .map(item => endAppleLiveActivity(config, item, timestamp)));
    if (results.some(result => result.status === 'rejected' || !result.value.delivered && !result.value.discardToken)) {
      console.warn(JSON.stringify({ event: 'valuation_live_activity_retirement_delivery_failed' }));
    }
  }

  private async pruneValuationLiveActivityCancellations(timestamp: number): Promise<number | undefined> {
    let nextExpiry: number | undefined;
    await this.ctx.storage.transaction(async tx => {
      const value = await tx.get(valuationLiveActivityCancellationStorageKey);
      const current = readValuationLiveActivityCancellations(value);
      const retained = current.filter(item => item.expiresAt > timestamp);
      nextExpiry = retained.length ? Math.min(...retained.map(item => item.expiresAt)) : undefined;
      if (retained.length !== current.length || value !== undefined && !current.length) {
        if (retained.length) await tx.put(valuationLiveActivityCancellationStorageKey, retained);
        else await tx.delete(valuationLiveActivityCancellationStorageKey);
      }
    });
    return nextExpiry;
  }

  async maintainValuationLiveActivities(): Promise<void> {
    try {
      await this.runValuationLiveActivityMaintenance();
    } catch (error) {
      console.error(JSON.stringify({
        event: 'valuation_live_activity_maintenance_failed',
        category: error instanceof Error ? error.name : 'Unknown',
      }));
      try {
        const state = await this.ctx.storage.get([
          valuationLiveActivityStorageKey, valuationLiveActivityCancellationStorageKey,
        ]);
        const registrations = readValuationLiveActivityRegistrations(state.get(valuationLiveActivityStorageKey));
        const cancellations = readValuationLiveActivityCancellations(
          state.get(valuationLiveActivityCancellationStorageKey),
        );
        if (registrations.length || cancellations.length) await this.ensureValuationLiveActivityMaintenance(60);
      } catch (recoveryError) {
        this.valuationMaintenanceBootstrapped = false;
        console.error(JSON.stringify({
          event: 'valuation_live_activity_maintenance_recovery_failed',
          category: recoveryError instanceof Error ? recoveryError.name : 'Unknown',
        }));
      }
    }
  }

  private async runValuationLiveActivityMaintenance(): Promise<void> {
    this.deleteSchedules('maintainValuationLiveActivities');
    if (this.deleting || this.deletionCleanup) return;
    const timestamp = Date.now();
    const nextCancellationExpiry = await this.pruneValuationLiveActivityCancellations(timestamp);
    const config = applePushConfiguration(this.env);
    const registrations = readValuationLiveActivityRegistrations(
      await this.ctx.storage.get(valuationLiveActivityStorageKey),
    );
    if (!config) {
      await Promise.all([
        this.ctx.storage.delete(valuationLiveActivityStorageKey),
        this.ctx.storage.delete(valuationLiveActivityCancellationStorageKey),
      ]);
      return;
    }
    if (registrations.length === 0) {
      if (nextCancellationExpiry !== undefined) {
        await this.ensureValuationLiveActivityMaintenance(
          Math.max(1, Math.ceil((nextCancellationExpiry - timestamp) / 1000)),
        );
      }
      return;
    }
    let workspace: WorkspaceRecord;
    try { workspace = await this.record(); }
    catch (error) {
      if (error instanceof WorkspaceUnavailableError || error instanceof WorkspaceAccessRevokedError) {
        await this.clearNativeValuationLiveActivities();
      } else {
        await this.ensureValuationLiveActivityMaintenance(60);
      }
      return;
    }
    for (const registration of registrations) {
      if (registration.expiresAt <= timestamp) {
        await this.mutateCurrentLiveActivity(registration);
        continue;
      }
      let accessActive: boolean;
      try { accessActive = await nativeWorkspaceAccessActive(this.env, workspace, registration.sessionHash); }
      catch { continue; }
      if (!accessActive) {
        const retired = await this.detachLiveActivities(item => this.sameLiveActivity(item, registration));
        await this.endDetachedLiveActivities(retired, config);
        continue;
      }
      if (registration.nextAttemptAt !== undefined && registration.nextAttemptAt > timestamp) continue;
      if (!this.store.hasValuationCommand(registration.conversationId)) {
        const current = await this.currentLiveActivity(registration);
        if (!current) continue;
        try {
          const result = await sendAppleLiveActivity(config, current, 'failed', timestamp, false);
          if (result.delivered || result.discardToken) await this.mutateCurrentLiveActivity(current);
          else await this.mutateCurrentLiveActivity(current,
            value => ({ ...value, nextAttemptAt: timestamp + (result.retryable ? 60_000 : 5 * 60_000) }));
        } catch {
          await this.mutateCurrentLiveActivity(current,
            value => ({ ...value, nextAttemptAt: timestamp + 60_000 }));
        }
        continue;
      }
      const state = valuationLiveActivityState(readVoiceValuationJob(this.store, registration.conversationId));
      const heartbeat = registration.lastState === state && registration.lastPublishedAt !== undefined
        && registration.silentState === undefined;
      if (heartbeat && timestamp - registration.lastPublishedAt! < valuationLiveActivityRefreshInterval) continue;
      const current = await this.currentLiveActivity(registration);
      if (!current) continue;
      try {
        const result = await sendAppleLiveActivity(
          config, current, state, timestamp, current.silentState !== state && !heartbeat, heartbeat,
        );
        if (result.discardToken || result.delivered && (state === 'ready' || state === 'failed')) {
          await this.mutateCurrentLiveActivity(current);
        } else if (result.delivered) {
          await this.mutateCurrentLiveActivity(current,
            value => {
              const { nextAttemptAt: _nextAttemptAt, silentState: _silentState, ...retained } = value;
              return { ...retained, lastState: state, lastPublishedAt: timestamp };
            });
        } else {
          const retryAt = timestamp + (result.retryable ? 60_000 : 5 * 60_000);
          await this.mutateCurrentLiveActivity(current, value => ({ ...value, nextAttemptAt: retryAt }));
        }
        if (!result.delivered && !result.retryable) {
          console.error(JSON.stringify({ event: 'valuation_live_activity_push_rejected', reason: result.reason ?? 'unknown' }));
        }
      } catch (error) {
        await this.mutateCurrentLiveActivity(current,
          value => ({ ...value, nextAttemptAt: timestamp + 60_000 }));
        console.error(JSON.stringify({
          event: 'valuation_live_activity_push_failed',
          category: error instanceof Error ? error.name : 'Unknown',
        }));
      }
    }
    const current = readValuationLiveActivityRegistrations(
      await this.ctx.storage.get(valuationLiveActivityStorageKey),
    );
    if (current.length && !this.deleting && !this.deletionCleanup) {
      const oldest = Math.min(...current.map(item => item.registeredAt));
      await this.ensureValuationLiveActivityMaintenance(timestamp - oldest < 15 * 60 * 1000 ? 15 : 60);
    } else if (nextCancellationExpiry !== undefined && !this.deleting && !this.deletionCleanup) {
      await this.ensureValuationLiveActivityMaintenance(
        Math.max(1, Math.ceil((nextCancellationExpiry - timestamp) / 1000)),
      );
    }
  }
}
