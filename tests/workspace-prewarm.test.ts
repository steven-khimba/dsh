import { describe, expect, it, vi } from 'vitest';
import { issueNativeSession, readNativePrincipal } from '../apps/gateway/src/native-sessions.js';
import { hash, now } from '../apps/gateway/src/security.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

describe('workspace warming after sign-in', () => {
  it('warms without AI consent for a native device whose workspace authority is still active', async () => {
    const { env, workspace } = await createWorkspaceFixture();
    env.NATIVE_IOS_ORGANISATIONS = 'org-a';
    const { accessToken } = await issueNativeSession(env, 'alice');
    const principal = await readNativePrincipal(env, accessToken);
    if (!principal) throw new Error('The test device could not authenticate');
    const { sessionHash, accessHash } = principal;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.prewarm(sessionHash, accessHash);
    expect(launch).not.toHaveBeenCalled();
    await workspace.warmAfterSignIn({ sessionHash, accessHash });
    expect(launch).toHaveBeenCalledOnce();
  });

  it('does not warm a native workspace whose access was revoked after enqueueing', async () => {
    const { env, db, workspace } = await createWorkspaceFixture();
    env.NATIVE_IOS_ORGANISATIONS = 'org-a';
    const { accessToken } = await issueNativeSession(env, 'alice');
    const principal = await readNativePrincipal(env, accessToken);
    if (!principal) throw new Error('The test device could not authenticate');
    const { sessionHash, accessHash } = principal;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.prewarm(sessionHash, accessHash);
    db.raw.prepare('DELETE FROM sessions WHERE token_hash=?').run(sessionHash);
    await workspace.warmAfterSignIn({ sessionHash, accessHash });
    expect(launch).not.toHaveBeenCalled();
  });

  it('queues startup durably without waiting for the runtime', async () => {
    const { workspace } = await createWorkspaceFixture();
    const launch = vi.spyOn(workspace, 'launch').mockImplementation(() => new Promise(() => {}));
    const sessionHash = await hash('alice');
    await workspace.prewarm(sessionHash);
    expect(await workspace.listSchedules('warmAfterSignIn')).toEqual([
      expect.objectContaining({ callback: 'warmAfterSignIn', payload: { sessionHash } }),
    ]);
    expect(launch).not.toHaveBeenCalled();
  });

  it('reuses an already running workspace without scheduling another start', async () => {
    const { workspace, container } = await createWorkspaceFixture();
    const renew = vi.spyOn(workspace, 'renewActivityTimeout');
    container.running = true;
    await workspace.prewarm(await hash('alice'));
    expect(await workspace.listSchedules('warmAfterSignIn')).toEqual([]);
    expect(renew).toHaveBeenCalledOnce();
  });

  it('keeps only the newest sign-in queued for a stopped workspace', async () => {
    const { workspace } = await createWorkspaceFixture();
    await workspace.prewarm('previous-session');
    const sessionHash = await hash('alice');
    await workspace.prewarm(sessionHash);
    expect(await workspace.listSchedules('warmAfterSignIn')).toEqual([
      expect.objectContaining({ payload: { sessionHash } }),
    ]);
  });

  it('starts the runtime for a live session belonging to the workspace owner and organisation', async () => {
    const { workspace } = await createWorkspaceFixture();
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    const sessionHash = await hash('alice');
    await workspace.prewarm(sessionHash);
    await workspace.warmAfterSignIn({ sessionHash });
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each(['signed out', 'expired', 'other user', 'organisation changed', 'membership revoked', 'organisation deleted'])(
    'does not start when the sign-in is %s', async state => {
      const { workspace, db } = await createWorkspaceFixture();
      const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const sessionHash = await hash(state === 'other user' ? 'bob' : 'alice');
      await workspace.prewarm(sessionHash);
      if (state === 'signed out') db.raw.prepare('DELETE FROM sessions WHERE token_hash=?').run(sessionHash);
      if (state === 'expired') db.raw.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').run(now() - 1, sessionHash);
      if (state === 'organisation changed') db.raw.prepare("UPDATE sessions SET organisation_id='org-b' WHERE token_hash=?").run(sessionHash);
      if (state === 'membership revoked') db.raw.prepare("UPDATE memberships SET status='revoked' WHERE user_id='alice'").run();
      if (state === 'organisation deleted') db.raw.prepare("UPDATE organisations SET deleted_at=? WHERE id='org-a'").run(now());
      await workspace.warmAfterSignIn({ sessionHash });
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it('cancels a pending start when the user explicitly stops the workspace', async () => {
    const { workspace } = await createWorkspaceFixture();
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    const sessionHash = await hash('alice');
    await workspace.prewarm(sessionHash);
    await workspace.stopWorkspace();
    expect(await workspace.listSchedules('warmAfterSignIn')).toEqual([]);
    await workspace.warmAfterSignIn({ sessionHash });
    expect(launch).not.toHaveBeenCalled();
  });

  it('does not revive a workspace stopped while the alarm callback checks authority', async () => {
    const { workspace } = await createWorkspaceFixture();
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    const sessionHash = await hash('alice');
    await workspace.prewarm(sessionHash);
    const list = workspace.listSchedules.bind(workspace);
    vi.spyOn(workspace, 'listSchedules').mockImplementationOnce(async callback => {
      const rows = await list(callback);
      await workspace.stopWorkspace();
      return rows;
    });
    await workspace.warmAfterSignIn({ sessionHash });
    expect(launch).not.toHaveBeenCalled();
  });

  it('logs a sanitised failure without retrying an unsuccessful warm start', async () => {
    const { workspace } = await createWorkspaceFixture();
    const launch = vi.spyOn(workspace, 'launch').mockRejectedValue(new Error('private runtime detail'));
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sessionHash = await hash('alice');
    await workspace.prewarm(sessionHash);
    await expect(workspace.warmAfterSignIn({ sessionHash })).resolves.toBeUndefined();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'workspace_prewarm_failed', category: 'Error' }));
  });
});
