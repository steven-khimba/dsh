import type { Context } from '@deepseek-ai/cordis';
import '@deepseek-ai/dsh-agent';
import '@deepseek-ai/dsh-tools';
import '@deepseek-ai/dsh-host-webserver';
import '@deepseek-ai/dsh-workspace';
import { RemotePersistence } from './persistence.js';
import { DurableAttachments } from './attachments.js';
import { installStorage } from './storage.js';
import { hydrateFiles, syncFiles } from './files.js';
import { rpc } from './client.js';
export const name = 'hosted-office';
export const inject = ['storage'];
export async function apply(ctx: Context) {
  await hydrateFiles();
  installStorage(ctx);
  ctx.plugin(RemotePersistence);
  ctx.plugin(DurableAttachments, { dshHome: process.env.DSH_HOME, maxMessageImageBytes: 52428800 });
  ctx.inject(['workspaceRegistry'], async ctx => {
    if (!ctx.workspaceRegistry.list().length) await ctx.workspaceRegistry.create(process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace', 'My workspace');
  });
  ctx.inject(['sessionPersistence', 'webServer', 'agents', 'tools'], ctx => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      await rpc('/run/start', { sessionId: agent.session.id });
      if (!timers.has(agent.session.id)) timers.set(agent.session.id, setTimeout(() => agent.cancel({ kind: 'hook', reason: 'The 15 minute task limit was reached.' }), 15 * 60 * 1000));
      await hydrateFiles(); await syncFiles();
      return next();
    });
    ctx.on('tools/execute', async (_execution, next) => { await hydrateFiles(); const result = await next(); await syncFiles(); return result; });
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return;
      clearTimeout(timers.get(agent.session.id)); timers.delete(agent.session.id);
      void (async () => { await ctx.sessionPersistence.flush(); await syncFiles(); await rpc('/run/end', { sessionId: agent.session.id }); })()
        .catch(() => ctx.logger.error('Office save is incomplete. Retry saving before leaving.'));
    });
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/__office/flush', handler: async (_req, res) => {
      try { await ctx.sessionPersistence.flush(); await syncFiles(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }
      catch { res.writeHead(503); res.end('Save incomplete'); }
    } }));
    const accountURL = new URL(process.env.OFFICE_ACCOUNT_URL ?? 'http://localhost:8787');
    const href = accountURL.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    ctx.effect(() => ctx.webServer.tapIndex(html => html.replace('</body>', `<a href="${href}" style="position:fixed;bottom:12px;right:18px;z-index:1000;padding:6px 10px;background:#fff;color:#555;border:1px solid #ddd;border-radius:6px;font:12px system-ui;text-decoration:none" aria-label="Return to DSH Office account and downloads">Account &amp; downloads ↗</a></body>`)));
    ctx.effect(() => () => { for (const timer of timers.values()) clearTimeout(timer); });
  });
}
