import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  auditNavigationPolicy,
  buildNavigationInventory,
  type NavigationInventory,
} from '../scripts/navigation-policy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let inventory: NavigationInventory;

function withSidebar(entry: NavigationInventory['sidebar'][number]): NavigationInventory {
  return { ...inventory, sidebar: [...inventory.sidebar, entry] };
}

describe('workspace navigation architecture guard', () => {
  beforeAll(async () => { inventory = await buildNavigationInventory(root); });

  it('matches the reviewed sidebar, account panels and compatibility redirects', () => {
    expect(auditNavigationPolicy(inventory)).toEqual([]);
  });

  it.each([
    ['office-files', 'Files'],
    ['office-chats', 'Chats'],
    ['office-connections', 'Connections'],
  ])('rejects restoring %s as a top-level section', (id, label) => {
    const errors = auditNavigationPolicy(withSidebar({ source: 'apps/frontend/src/regression.tsx', id, label }));
    expect(errors.some(error => error.includes('must remain a hidden compatibility redirect')
      || error.includes('must not be restored as a top-level sidebar destination'))).toBe(true);
  });

  it('rejects an unreviewed dynamic or literal sidebar destination', () => {
    expect(auditNavigationPolicy(withSidebar({
      source: 'apps/frontend/src/workspace.tsx', id: 'panelId(plugin.id)', label: 'Plugin',
    }))).toContain('Unapproved sidebar destination panelId(plugin.id) in apps/frontend/src/workspace.tsx; update the navigation contract before adding a top-level section.');
  });

  it('allows the reviewed array-backed destinations and subordinate mailbox pattern', () => {
    const reviewed = inventory.sidebar.filter(entry => entry.id === 'item.id'
      || entry.id === 'panelId(address.id)'
      || entry.id === 'office-calendar'
      || entry.id === 'office-today'
      || entry.id === 'office-website');
    expect(reviewed.map(entry => entry.id)).toEqual(expect.arrayContaining([
      'item.id', 'panelId(address.id)', 'office-calendar', 'office-today', 'office-website',
    ]));
    const errors = auditNavigationPolicy({ ...inventory, sidebar: reviewed });
    expect(errors).not.toContainEqual(expect.stringContaining('Unapproved sidebar destination'));
    expect(errors).not.toContainEqual(expect.stringContaining('must take both id and label'));
    expect(errors).not.toContainEqual(expect.stringContaining('must remain a labelled child'));
  });

  it('rejects a sidebar registration site outside the reviewed owners', () => {
    const moved = {
      ...inventory,
      sidebarReferenceSources: [...inventory.sidebarReferenceSources, 'apps/frontend/src/features/new-navigation.tsx'],
    };
    expect(auditNavigationPolicy(moved)).toContain(
      'Sidebar registration moved outside its reviewed owners: apps/frontend/src/features/new-navigation.tsx.',
    );
  });

  it('rejects disconnected dynamic labels in the shared registration helpers', () => {
    const changed = structuredClone(inventory);
    const generic = changed.sidebar.find(entry => entry.id === 'item.id');
    if (!generic) throw new Error('Expected the hosted navigation helper descriptor.');
    generic.label = 'Other label';
    expect(auditNavigationPolicy(changed)).toContain(
      'The hosted navigation helper must take both id and label from its audited navigation arrays.',
    );
  });

  it('keeps one canonical Properties panel', () => {
    const duplicate = {
      ...inventory,
      accountPanels: [...inventory.accountPanels, {
        source: 'packages/hosted-office/src/client/index.ts', id: 'second-properties', section: 'properties', label: 'Properties',
      }],
    };
    expect(auditNavigationPolicy(duplicate)).toContain(
      'Account navigation must declare exactly one canonical Properties panel: estate-properties.',
    );
  });

  it('keeps Connections inside the canonical Settings destination', () => {
    const moved = structuredClone(inventory);
    const connection = moved.legacyPanels.find(panel => panel.id === 'office-connections');
    if (!connection) throw new Error('Expected the legacy Connections redirect.');
    connection.redirect = 'office-connections-v2';
    expect(auditNavigationPolicy(moved)).toContain(
      'Legacy panel office-connections must keep its reviewed redirect to office-settings.',
    );
  });

  it('keeps old Files, Chats and Properties panel identities as redirects', () => {
    const withoutCatalogue = {
      ...inventory,
      legacyPanels: inventory.legacyPanels.filter(panel => panel.id !== 'estate-catalogue'),
    };
    expect(auditNavigationPolicy(withoutCatalogue)).toContain(
      'Legacy panel estate-catalogue must keep its reviewed redirect to estate-properties.',
    );
  });
});
