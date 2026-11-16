export interface NavigationEntry {
  source: string;
  id?: string;
  label?: string;
  name?: string;
  section?: string;
  redirect?: string;
  destination?: string;
}

export interface NavigationInventory {
  sidebar: NavigationEntry[];
  sidebarReferenceSources: string[];
  accountPanels: NavigationEntry[];
  legacyPanels: NavigationEntry[];
}

export function buildNavigationInventory(root: string): Promise<NavigationInventory>;
export function auditNavigationPolicy(inventory: NavigationInventory): string[];
export function auditRepositoryNavigation(root: string): Promise<string[]>;
