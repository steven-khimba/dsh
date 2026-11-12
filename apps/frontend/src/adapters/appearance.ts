export type Appearance = 'system' | 'light' | 'dark';
export interface AppearanceController {
  readonly preference: Appearance;
  readonly resolved: 'light' | 'dark';
  setPreference(value: Appearance): 'light' | 'dark';
}
const storageKey = 'dsh.office.appearance.v1';
const isAppearance = (value: unknown): value is Appearance => value === 'system' || value === 'light' || value === 'dark';

export function installAppearance(): AppearanceController {
  const host = window as Window & { officeAppearance?: AppearanceController };
  if (host.officeAppearance) return host.officeAppearance;
  const root = document.documentElement;
  const media = matchMedia('(prefers-color-scheme: dark)');
  let stored: unknown;
  try { stored = localStorage.getItem(storageKey); } catch { /* Storage is optional. */ }
  const initial = root.dataset['appearancePreference'];
  let preference: Appearance = isAppearance(initial) ? initial : isAppearance(stored) ? stored : 'system';
  let resolved: 'light' | 'dark' = preference === 'system' ? media.matches ? 'dark' : 'light' : preference;
  const apply = (next: Appearance, cache: boolean, announce: boolean) => {
    if (!isAppearance(next)) throw new TypeError('Appearance must be system, light or dark.');
    const nextResolved = next === 'system' ? media.matches ? 'dark' : 'light' : next;
    const changed = preference !== next || resolved !== nextResolved;
    preference = next; resolved = nextResolved;
    root.dataset['appearancePreference'] = preference;
    root.dataset['appearance'] = resolved;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', resolved === 'dark' ? '#111214' : '#ffffff');
    if (cache) { try { localStorage.setItem(storageKey, next); } catch { /* Private browsing can block the cache. */ } }
    if (announce && changed) dispatchEvent(new CustomEvent('dsh-office:appearance-change', { detail: { preference, resolved } }));
    return resolved;
  };
  const controller: AppearanceController = {
    get preference() { return preference; }, get resolved() { return resolved; },
    setPreference(next) { return apply(next, true, true); },
  };
  Object.defineProperty(host, 'officeAppearance', { value: controller, enumerable: false, configurable: false, writable: false });
  media.addEventListener('change', () => { if (preference === 'system') apply('system', false, true); });
  window.addEventListener('storage', event => { if (event.key === storageKey && isAppearance(event.newValue)) apply(event.newValue, false, true); });
  apply(preference, false, false);
  return controller;
}
