import { accountLaunchDestination, accountLaunchSection } from './account-launch.js';
import { buyerEvidenceWebsitePath, consumerPortalWebsitePaths, websiteCataloguePaths, websiteIntakePath, websitePublicSitePath } from './crm-website-intake.js';
import type { Env } from './types.js';

const estateWelcomeImage = '/images/estate-welcome.webp';
const sharedAccountPaths = [
  '/health', '/auth', '/oidc', '/connections', '/office-panel', '/account', '/api/mobile/v1', '/ios/open',
  websiteIntakePath, buyerEvidenceWebsitePath, ...consumerPortalWebsitePaths, ...websiteCataloguePaths,
  // The build owns hashed modules under one reserved namespace.
  '/office-assets', '/appearance.js', '/paper-tokens.css', '/office-theme.css',
  '/images', '/crm-brochure-fonts',
  '/api/crm', '/api/workspace/valuation-enquiry-prefill',
  estateWelcomeImage, '/office-assets',
  '/api/me', '/api/organisation', '/api/preferences', '/api/estate-agents',
  '/api/today', '/api/drafts', '/api/calendar-mock', '/api/todo', '/api/email', '/api/files', '/api/property-results', '/api/property-files', '/api/document-previews',
  '/api/conversations', '/api/members', '/api/invitations', '/api/office-logo', '/api/agency-email-addresses', '/api/website-pages', '/api/usage',
  '/website/v1/staff',
];

const sharedAccountExactPaths = new Set([
  '/.well-known/apple-app-site-association', '/ios/auth/callback',
  '/api/workspace', '/api/workspace/launch', '/api/workspace/stop', '/api/workspace/upload',
]);

export function isWorkspaceShellAsset(pathname: string): boolean {
  try {
    const decoded = new URL(decodeURIComponent(pathname), 'https://internal.invalid').pathname
      .replace(/\/+/gu, '/').replace(/^\/account(?=\/)/u, '');
    return /^\/workspace-shell(?:\.html)?\/?$/u.test(decoded);
  } catch { return true; }
}

export function workspaceOrigin(env: Env, id: string): string {
  if (env.WORKSPACE_ROUTING === 'shared') return env.APP_ORIGIN;
  return env.ENVIRONMENT === 'local' ? `http://w-${id}.localhost:8787` : `https://w-${id}.${env.WORKSPACE_DOMAIN}`;
}

export function isSharedWorkspacePath(pathname: string): boolean {
  if (pathname === websitePublicSitePath) return false;
  if (pathname === '/website/v1/public/news' || pathname.startsWith('/website/v1/public/news/')) return false;
  if (pathname.startsWith('/website/v1/public/pages/')) return false;
  if (sharedAccountExactPaths.has(pathname)) return false;
  return !sharedAccountPaths.some(path => pathname === path || pathname.startsWith(`${path}/`));
}

export function requestCookie(request: Request, name: string): string | undefined {
  return request.headers.get('cookie')?.split(';').map(value => value.trim())
    .find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function workspaceCookie(env: Env, token: string): string {
  const name = env.ENVIRONMENT === 'local' ? 'office_workspace' : '__Host-office_workspace';
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${env.ENVIRONMENT === 'local' ? '' : '; Secure'}`;
}

function accountScreen(screen: string | null | undefined): string | undefined {
  if (!screen) return undefined;
  const section = accountLaunchSection.safeParse(screen.split('/')[0]).data;
  if (!section) return undefined;
  if (accountLaunchDestination(section, `#${screen}`)) return screen;
  return accountLaunchDestination(section, `#${section}`) ? section : undefined;
}

export function sharedAccountEntry(url: URL, env: Env, preferredScreen?: string): Response {
  const target = new URL(`/account${url.search}`, env.APP_ORIGIN);
  const screen = accountScreen(preferredScreen) ?? accountScreen(url.searchParams.get('screen'));
  if (screen) target.hash = screen;
  return new Response(null, { status: 303, headers: {
    location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  } });
}

export function legacyWorkspaceAccountEntry(url: URL, env: Env): Response | undefined {
  if (url.pathname === '/' || url.pathname === '/index.html') return sharedAccountEntry(url, env);
  let path: string;
  try { path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/gu, ''); }
  catch { return undefined; }
  const screen = accountScreen(path);
  return screen ? sharedAccountEntry(url, env, screen) : undefined;
}
