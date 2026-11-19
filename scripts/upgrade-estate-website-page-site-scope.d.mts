export interface WebsitePageSiteScopeInspection {
  state: 'needed' | 'current';
  pages: number;
  versions: number;
  pauseGuards: number;
}

export function inspectWebsitePageSiteScope(row: Record<string, unknown>): WebsitePageSiteScopeInspection;
export function assertWebsitePageSiteScopeReady(row: Record<string, unknown>): WebsitePageSiteScopeInspection;
export function assertWebsitePageSiteScopeSchemaState(metadata: unknown): 'needed' | 'current';
export function assertWebsitePageSiteScopeVerified(
  results: unknown[],
  before: Pick<WebsitePageSiteScopeInspection, 'pages' | 'versions'>,
): WebsitePageSiteScopeInspection;
export function websitePageSiteScopeUpgrade(argv?: string[]): Promise<void>;
