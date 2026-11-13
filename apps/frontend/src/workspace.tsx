import { useSyncExternalStore } from 'react';
import { EmailPage } from './features/email/EmailPage.js';
import { installWorkspaceStyle } from './adapters/workspace-style.js';
import type { OfficeWorkspaceContext, WorkspaceProfileSource } from './contracts/workspace-host.js';
import { DialogActivityProvider } from './shared/Dialog.js';

const EMAIL_PANEL_ID = 'dsh-email.workbench';

/** Called by the existing hosted-office plugin with its authenticated context source. */
export function mountOfficeViews(ctx: OfficeWorkspaceContext, source: WorkspaceProfileSource, css: string): void {
  function EmailPanel() {
    const profile = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
    const panelInfo = useSyncExternalStore(ctx.layout.panelInfo.subscribe, ctx.layout.panelInfo.getSnapshot, ctx.layout.panelInfo.getSnapshot);
    return <DialogActivityProvider active={panelInfo.activePanelId === EMAIL_PANEL_ID}>
      {profile?.organisationId ? <EmailPage key={profile.organisationId} organisationId={profile.organisationId} /> : <p role="status">Opening email…</p>}
    </DialogActivityProvider>;
  }
  function EmailIcon() {
    return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 6 9 7 9-7" /></svg>;
  }
  ctx.effect(() => installWorkspaceStyle(css), 'office: owned view styles');
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: EMAIL_PANEL_ID }, EmailPanel)), 'office: email workbench');
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: EMAIL_PANEL_ID, order: 35, label: () => 'Email' }, EmailIcon)), 'office: email navigation');
}
