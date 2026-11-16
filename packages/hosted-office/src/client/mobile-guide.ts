import type { PropertyWorkSidebarController } from './property-work-sidebar.js';

/** Keep the empty mobile guide from covering chat without closing actual files. */
export function collapseMobileGuide(sidebar: PropertyWorkSidebarController, enabled: boolean): boolean {
  if (!enabled || !sidebar.isExpanded() || sidebar.active()?.kind !== 'guide') return false;
  sidebar.toggleExpanded();
  return true;
}
