import { describe, expect, it, vi } from 'vitest';
import worker from '../apps/gateway/src/index.js';
import { now } from '../apps/gateway/src/security.js';
import { environment } from './helpers.js';

describe('scheduled maintenance isolation', () => {
  it('attempts deletion recovery for every workspace across pages each run', async () => {
    const { env, db, stub } = await environment();
    const insert = db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at,deleted_at) VALUES(?,?,?,?,?)');
    for (let i = 0; i < 101; i += 1) insert.run(i.toString(16).padStart(32, '0'), 'org-a', 'alice', now(), now());
    stub.resumeWorkspaceDeletion.mockRejectedValueOnce(new Error('transient deletion failure'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(worker.scheduled({} as ScheduledController, env)).rejects.toThrow('Scheduled maintenance did not complete');
    expect(stub.resumeWorkspaceDeletion).toHaveBeenCalledTimes(101);
    expect(stub.purgeDeleted).toHaveBeenCalledTimes(100);
  });
  it('continues other jobs, draft expiry and workspace recovery when a job cannot be re-armed', async () => {
    const { env, db, stub } = await environment();
    const ts = now();
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)')
      .run('org-a', ts, 'alice');
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run('a'.repeat(32), 'org-a', 'alice', ts);
    db.raw.prepare('INSERT INTO office_drafts(organisation_id,user_id,id,kind,resource_id,base_revision,revision,data_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('org-a', 'alice', 'old', 'chat', 'session', 'null', crypto.randomUUID(), '{}', ts - 31 * 86400);
    const insert = db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES(?,'org-a','alice','property_assistant','property','queued','{}',?,?)");
    insert.run('broken', ts, ts); insert.run('healthy', ts, ts);
    const healthy = vi.fn(async () => {});
    env.ESTATE_JOBS = { getByName: (id: string) => ({ enqueue: id === 'broken' ? async () => { throw new Error('unavailable'); } : healthy }) } as unknown as typeof env.ESTATE_JOBS;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(worker.scheduled({} as ScheduledController, env)).rejects.toThrow('Scheduled maintenance did not complete');

    expect(healthy).toHaveBeenCalledWith('healthy');
    expect(db.raw.prepare('SELECT id FROM office_drafts WHERE id=?').get('old')).toBeUndefined();
    expect(stub.resumeWorkspaceDeletion).toHaveBeenCalledOnce();
    expect(stub.purgeDeleted).toHaveBeenCalledOnce();
  });

  it('continues workspace maintenance when session expiry cannot run', async () => {
    const { env, db, stub } = await environment();
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run('b'.repeat(32), 'org-a', 'alice', now());
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async () => { throw new Error('D1 temporarily unavailable'); })
      .mockImplementation(batch);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(worker.scheduled({} as ScheduledController, env)).rejects.toThrow('Scheduled maintenance did not complete');

    expect(stub.resumeWorkspaceDeletion).toHaveBeenCalledOnce();
  });
});
