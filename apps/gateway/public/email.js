/* Launcher shell only: opens the native dsh-email workbench in the workspace.
   The inbox implementation is the bundled native client, not this file. */
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

export function emailPage() {
  return '<header class="page-heading"><div><p class="eyebrow">EMAIL</p><h1>Opening Email…</h1><p>Opening your inbox in your private workspace…</p></div></header><section class="panel" id="email-launch" aria-live="polite" aria-busy="true"><p role="status">Starting your workspace…</p></section>';
}

export function createEmailController({ launch, navigate, isCurrent }) {
  let generation = 0;
  let root;
  let organisationId;
  let loading = false;
  let error = '';

  const current = version => version === generation && root?.isConnected && isCurrent(organisationId);

  function reset() {
    generation++;
    if (root) root.innerHTML = '';
    root = undefined;
    organisationId = undefined;
    loading = false;
    error = '';
  }

  function draw() {
    if (!root?.isConnected || !isCurrent(organisationId)) return;
    root.setAttribute('aria-busy', String(loading));
    if (error) {
      root.innerHTML = `<div role="alert"><h2>Email could not open</h2><p>${esc(error)}</p><button type="button" class="secondary" data-email-retry>Try again</button></div>`;
      root.querySelector('[data-email-retry]')?.addEventListener('click', () => void open());
      return;
    }
    root.innerHTML = '<p role="status">Opening your inbox in your private workspace…</p>';
  }

  async function open() {
    const version = ++generation;
    loading = true;
    error = '';
    draw();
    try {
      const result = await launch({ intent: 'email' }, organisationId);
      if (current(version)) navigate(result.url);
    } catch (failure) {
      if (current(version)) error = failure instanceof Error ? failure.message : 'Email could not be opened.';
    } finally {
      if (current(version)) {
        loading = false;
        draw();
      }
    }
  }

  return {
    reset,
    bind(element, context) {
      reset();
      root = element.querySelector('#email-launch');
      organisationId = context.organisationId;
      void open();
    },
  };
}
