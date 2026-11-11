(() => {
  const root = document.documentElement;
  const storageKey = 'dsh.office.appearance.v1';
  const allowed = new Set(['system', 'light', 'dark']);
  const media = matchMedia('(prefers-color-scheme: dark)');
  const stored = () => {
    try {
      const value = localStorage.getItem(storageKey);
      return allowed.has(value) ? value : null;
    } catch {
      return null;
    }
  };
  let preference = allowed.has(root.dataset.appearancePreference)
    ? root.dataset.appearancePreference
    : stored() ?? 'system';
  let resolved;

  function apply(next, { cache = true, announce = true } = {}) {
    if (!allowed.has(next)) throw new TypeError('Appearance must be system, light or dark.');
    preference = next;
    const nextResolved = next === 'system' ? (media.matches ? 'dark' : 'light') : next;
    const changed = resolved !== nextResolved || root.dataset.appearancePreference !== next;
    resolved = nextResolved;
    root.dataset.appearancePreference = next;
    root.dataset.appearance = nextResolved;
    root.style.colorScheme = nextResolved;
    document.querySelector?.('meta[name="theme-color"]')
      ?.setAttribute('content', nextResolved === 'dark' ? '#111214' : '#ffffff');
    if (cache) {
      try { localStorage.setItem(storageKey, next); } catch { /* Private browsing may block local storage. */ }
    }
    if (announce && changed) {
      dispatchEvent(new CustomEvent('dsh-office:appearance-change', {
        detail: { preference: next, resolved: nextResolved },
      }));
    }
    return nextResolved;
  }

  const change = () => {
    if (preference === 'system') apply('system', { cache: false });
  };
  if (typeof media.addEventListener === 'function') media.addEventListener('change', change);
  else media.addListener?.(change);
  window.addEventListener?.('storage', event => {
    if (event.key === storageKey && allowed.has(event.newValue)) {
      apply(event.newValue, { cache: false });
    }
  });

  const appearance = {
    get preference() { return preference; },
    get resolved() { return resolved; },
    setPreference(next) { return apply(next); },
  };
  Object.defineProperty(window, 'officeAppearance', {
    value: appearance, enumerable: false, configurable: false, writable: false,
  });
  apply(preference, { announce: false });
})();
