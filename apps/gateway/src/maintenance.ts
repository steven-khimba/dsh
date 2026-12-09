import { purgeExpiredDrafts } from './drafts.js';
import { purgeEstateDraftMaterial } from './estate-draft-material.js';
import { purgeEstateVoiceDrafts } from './estate-voice.js';
import { processEstateJobs } from './estate-agents.js';
import { pruneValuationLearning } from './valuation-learning.js';
import { processCrmBrochureJobs } from './crm-integration.js';
import { prunePropertyPriceRegisterSnapshots, refreshPropertyPriceRegisterSnapshot } from './property-price-register-refresh.js';
import { pruneCroEircodeLookupMisses } from './eircode-lookup-misses.js';
import { reconcileWebsiteMedia } from './website-media.js';
import { runMaintenancePhase } from './maintenance-phase.js';
import { pruneModelUserUsage } from './model-usage.js';
import { now } from './security.js';
import type { Env } from './types.js';

/**
 * Scheduled maintenance, extracted from index.ts so the HTTP edge module
 * stays below the repository file-size cap. Audit events are intentionally
 * retained here: they are the compliance record for membership and grant
 * changes, unlike the expired sessions/invitations pruned below.
 */
export async function runScheduledMaintenance(event: ScheduledController, env: Env): Promise<void> {
  if (event.cron === '37 7 * * *') {
    const result = await refreshPropertyPriceRegisterSnapshot(env.FILES);
    console.info(JSON.stringify({
      event: 'property_price_register_refresh', outcome: result.outcome, snapshotId: result.manifest?.snapshotId,
      records: result.manifest?.records,
    }));
    if (result.outcome === 'refreshed' || result.outcome === 'unchanged') {
      const protectedSnapshots = new Set([result.manifest.snapshotId]);
      if (result.outcome === 'refreshed' && result.previousSnapshotId) protectedSnapshots.add(result.previousSnapshotId);
      try { await prunePropertyPriceRegisterSnapshots(env.FILES, protectedSnapshots); }
      catch (error) {
        console.error(JSON.stringify({ event: 'property_price_register_retention_failed', category: error instanceof Error ? error.name : 'Unknown' }));
      }
    }
    return;
  }
  const failures: unknown[] = [];
  await runMaintenancePhase('expired_eircode_lookup_misses', () => pruneCroEircodeLookupMisses(env.FILES), failures);
  await runMaintenancePhase('expired_model_usage', () => pruneModelUserUsage(env.DB), failures);
  await runMaintenancePhase('expired_model_usage_counters', () => env.DB.prepare("DELETE FROM model_usage WHERE day<date(?, 'unixepoch')").bind(now() - 400 * 86400).run(), failures);
  await runMaintenancePhase('expired_sessions', () => env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now()),
    env.DB.prepare(`UPDATE sessions SET previous_refresh_hash=NULL,refresh_request_id=NULL,
      refresh_recovery_until=NULL,refresh_recovery_payload=NULL WHERE token_kind='ios' AND refresh_recovery_until<=?`).bind(now()),
    env.DB.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(now()),
    env.DB.prepare('DELETE FROM workspace_tickets WHERE expires_at<?').bind(now()),
    env.DB.prepare('DELETE FROM workspace_sessions WHERE expires_at<?').bind(now()),
  ]), failures);
  await runMaintenancePhase('expired_invitations', () => env.DB.prepare('DELETE FROM invitations WHERE expires_at<? AND redeemed_at IS NULL').bind(now()).run(), failures);
    await runMaintenancePhase('estate_jobs', () => processEstateJobs(env), failures);
  await runMaintenancePhase('dsh_brochure_jobs', () => processCrmBrochureJobs(env), failures);
  await runMaintenancePhase('website_media', () => reconcileWebsiteMedia(env), failures);
  await Promise.all([
    runMaintenancePhase('valuation_learning', () => pruneValuationLearning(env), failures),
    runMaintenancePhase('drafts', () => purgeExpiredDrafts(env), failures),
    runMaintenancePhase('voice_drafts', () => purgeEstateVoiceDrafts(env), failures),
    runMaintenancePhase('draft_material', () => purgeEstateDraftMaterial(env), failures),
    runMaintenancePhase('operation_receipts', () => env.DB.prepare('DELETE FROM estate_operation_receipts WHERE created_at<?').bind(now() - 30 * 86400).run(), failures),
  ]);
  await runMaintenancePhase('workspaces', async () => {
    // Page through the complete inventory: deletion recovery is an hourly
    // retry, and a rotating single page could delay it by days at scale.
    const batchSize = 50;
    let after = '';
    while (true) {
      const workspaces = await env.DB.prepare('SELECT id FROM workspaces WHERE id>? ORDER BY id LIMIT ?')
        .bind(after, batchSize).all<{ id: string }>();
      if (!workspaces.results.length) break;
      for (const workspace of workspaces.results) {
        const stub = env.WORKSPACES.getByName(workspace.id);
        try {
          if (!await stub.resumeWorkspaceDeletion()) await stub.purgeDeleted();
        } catch (error) {
          failures.push(error);
          console.error(JSON.stringify({ event: 'workspace_maintenance_failed', workspaceId: workspace.id, category: error instanceof Error ? error.name : 'Unknown' }));
        }
      }
      after = workspaces.results[workspaces.results.length - 1]!.id;
      if (workspaces.results.length < batchSize) break;
    }
  }, failures);
  if (failures.length) throw new AggregateError(failures, 'Scheduled maintenance did not complete');
}
