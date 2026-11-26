import { HTTPException } from 'hono/http-exception';
import type { Env, Principal, Role, WorkspaceRecord } from './types.js';
import { now } from './security.js';

export async function membership(env: Env, principal: Pick<Principal, 'userId' | 'organisationId'>, roles: Role[] = ['owner', 'admin', 'member']): Promise<Role> {
  if (!principal.organisationId) throw new HTTPException(409, { message: 'Choose an organisation first' });
  const row = await env.DB.prepare(`SELECT m.role FROM memberships m JOIN organisations o ON o.id=m.organisation_id
    WHERE m.organisation_id=? AND m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
    .bind(principal.organisationId, principal.userId).first<{ role: Role }>();
  if (!row || !roles.includes(row.role)) throw new HTTPException(403, { message: 'Organisation access is not permitted' });
  return row.role;
}
export async function privateWorkspace(env: Env, principal: Pick<Principal, 'userId' | 'organisationId'>): Promise<WorkspaceRecord> {
  await membership(env, principal);
  await env.DB.prepare('INSERT OR IGNORE INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
    .bind(crypto.randomUUID().replaceAll('-', ''), principal.organisationId, principal.userId, now()).run();
  const row = await env.DB.prepare('SELECT * FROM workspaces WHERE organisation_id=? AND user_id=? AND deleted_at IS NULL')
    .bind(principal.organisationId, principal.userId).first<WorkspaceRecord>();
  if (!row) throw new HTTPException(410, { message: 'Workspace has been deleted' });
  return row;
}
export async function audit(env: Env, action: string, outcome: string, principal?: Pick<Principal, 'userId' | 'organisationId'>, target?: string, id?: string): Promise<void> {
  const duplicate = id === undefined ? '' : ' ON CONFLICT(id) DO NOTHING';
  await env.DB.prepare(`INSERT INTO audit_events(id,organisation_id,user_id,action,target_id,outcome,created_at) VALUES(?,?,?,?,?,?,?)${duplicate}`)
    .bind(id ?? crypto.randomUUID(), principal?.organisationId ?? null, principal?.userId ?? null, action, target ?? null, outcome, now()).run();
}

export async function auditCompletedMutation(env: Env, action: string, principal: Pick<Principal, 'userId' | 'organisationId'>, target: string, id?: string): Promise<void> {
  try { await audit(env, action, 'success', principal, target, id); }
  catch (error) {
    console.error(JSON.stringify({ event: 'completed_mutation_audit_failed', action,
      category: error instanceof Error ? error.name : 'Unknown' }));
  }
}
export async function consumeModelRequest(env: Env, organisationId: string): Promise<boolean> {
  const row = await env.DB.prepare(`INSERT INTO model_usage(organisation_id,day,requests)
    SELECT id,?,1 FROM organisations WHERE id=? AND deleted_at IS NULL
    ON CONFLICT(organisation_id,day) DO UPDATE SET requests=requests+1
    WHERE requests < (SELECT daily_model_requests FROM organisations WHERE id=?) RETURNING requests`)
    .bind(new Date().toISOString().slice(0, 10), organisationId, organisationId).first();
  return row !== null;
}
