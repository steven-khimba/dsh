import { useSyncExternalStore } from 'react';
import { EmailPage } from './features/email/EmailPage.js';
import { installWorkspaceStyle } from './adapters/workspace-style.js';
import type { OfficeWorkspaceContext, WorkspaceProfileSource } from './contracts/workspace-host.js';

/** Called by the existing hosted-office plugin with its authenticated context source. */
export function mountOfficeViews(ctx: OfficeWorkspaceContext, source: WorkspaceProfileSource, css: string): void {
  function EmailPanel() {
    const profile = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
    return profile?.organisationId ? <EmailPage key={profile.organisationId} organisationId={profile.organisationId} /> : <p role="status">Opening email…</p>;
  }
  function EmailIcon() {
    return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 6 9 7 9-7" /></svg>;
  }
  ctx.effect(() => installWorkspaceStyle(css), 'office: owned view styles');
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'dsh-email.workbench' }, EmailPanel)), 'office: email workbench');
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'dsh-email.workbench', order: 35, label: () => 'Email' }, EmailIcon)), 'office: email navigation');
}
