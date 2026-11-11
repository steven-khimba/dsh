const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const providerName = provider => ({ google: 'Gmail', microsoft: 'Outlook', mock: 'Demo' })[provider];
const mailScope = connection => connection.scopes?.some(scope => connection.provider === 'google'
  ? scope === 'https://www.googleapis.com/auth/gmail.readonly'
  : ['Mail.Read', 'https://graph.microsoft.com/Mail.Read'].includes(scope));
const displayDate = value => value && Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '';

export function emailPage() {
  return '<header class="page-heading"><div><p class="eyebrow">EMAIL</p><h1>Inbox</h1><p>Your connected email, private to you.</p></div><a class="button secondary" href="#connections">Manage accounts</a></header><section id="email-inbox" aria-label="Email inbox" aria-busy="true"><p role="status">Loading your inbox…</p></section>';
}

// HTML messages are converted to inert text. No sender-controlled markup or remote images are displayed.
export function messageText(message) {
  if (message.text) return message.text;
  if (!message.html) return message.snippet || 'This message has no text content.';
  const template = document.createElement('template');
  template.innerHTML = message.html;
  template.content.querySelectorAll('script,style,iframe,object,embed').forEach(node => node.remove());
  template.content.querySelectorAll('br,p,div,tr,h1,h2,h3,li').forEach(node => node.append('\n'));
  return template.content.textContent?.trim() || message.snippet || 'This message has no text content.';
}

export function createEmailController({ api, isCurrent }) {
  let generation = 0;
  let request;
  let root;
  let organisationId;
  let accounts = [];
  let provider;
  let messages = [];
  let nextCursor;
  let selected;
  let loading = false;
  let error = '';
  let failedAction;
  const current = version => version === generation && root?.isConnected && isCurrent(organisationId);

  function reset() {
    generation++;
    request?.abort();
    request = undefined;
    if (root) root.innerHTML = '';
    root = undefined;
    accounts = [];
    provider = undefined;
    loading = false;
    messages = [];
    selected = undefined;
    nextCursor = undefined;
    error = '';
    failedAction = undefined;
  }
  function draw() {
    if (!root?.isConnected || !isCurrent(organisationId)) return;
    root.setAttribute('aria-busy', String(loading));
    const problem = error ? `<div class="email-error" role="alert"><p>${esc(error)}</p><div class="actions"><button class="secondary" data-email-retry>Try again</button><a href="#connections">Check email access</a></div></div>` : '';
    if (!accounts.length) {
      root.innerHTML = problem || (loading ? '<p role="status">Loading your inbox…</p>' : '<div class="panel email-empty"><h2>Connect your email</h2><p>Connect Gmail or Microsoft 365 and allow Email access to see your inbox here.</p><div class="actions"><a class="button" href="#connections">Connect email</a></div></div>');
    } else {
      root.innerHTML = `${provider === 'mock' ? '<aside class="panel" role="note"><strong>Estate agency demo</strong><p>These are fictional emails for trying the inbox. No mailbox is connected to this demo.</p></aside>' : ''}<div class="email-toolbar"><div><label for="email-account">Account</label><select id="email-account" ${loading ? 'disabled' : ''}>${accounts.map(account => `<option value="${account.provider}" ${provider === account.provider ? 'selected' : ''}>${providerName(account.provider)} · ${esc(account.email)}</option>`).join('')}</select></div><button class="secondary" data-email-refresh ${loading ? 'disabled' : ''}>Refresh</button></div>${problem}${selected ? `<article class="panel email-message"><button class="text-button" data-email-back>← Back to inbox</button><h2 tabindex="-1" data-email-subject>${esc(selected.subject || '(No subject)')}</h2><dl><dt>From</dt><dd>${esc(selected.from)}</dd>${selected.to ? `<dt>To</dt><dd>${esc(selected.to)}</dd>` : ''}<dt>Received</dt><dd>${esc(displayDate(selected.date))}</dd></dl><pre class="email-body">${esc(messageText(selected))}</pre></article>` : `<div class="email-list panel">${messages.length ? `<ul>${messages.map(item => `<li><button class="email-row ${item.unread ? 'email-unread' : ''}" data-email-message="${esc(item.id)}" ${loading ? 'disabled' : ''}><span class="email-row-heading"><span class="email-sender">${item.unread ? '<span class="email-unread-dot" aria-label="Unread">●</span> ' : ''}${esc(item.from || 'Unknown sender')}</span><time>${esc(displayDate(item.date))}</time></span><strong>${esc(item.subject || '(No subject)')}</strong><span class="email-preview">${esc(item.snippet)}</span></button></li>`).join('')}</ul>` : `<p class="email-empty" role="status">${loading ? 'Loading your inbox…' : error ? 'Your messages could not be loaded.' : 'Your inbox is empty.'}</p>`}</div>${nextCursor ? `<button class="secondary" data-email-more ${loading ? 'disabled' : ''}>Load more</button>` : ''}`}`;
    }
    root.querySelector('[data-email-retry]')?.addEventListener('click', () => failedAction?.());
    root.querySelector('[data-email-refresh]')?.addEventListener('click', () => void loadInbox());
    root.querySelector('[data-email-more]')?.addEventListener('click', () => void loadInbox(nextCursor));
    root.querySelector('#email-account')?.addEventListener('change', event => {
      provider = event.target.value;
      void loadInbox();
    });
    root.querySelector('[data-email-back]')?.addEventListener('click', () => { selected = undefined; draw(); root.querySelector('[data-email-message]')?.focus(); });
    root.querySelectorAll('[data-email-message]').forEach(button => button.addEventListener('click', () => void readMessage(button.dataset.emailMessage)));
  }
  async function run(operation, retry) {
    request?.abort();
    request = new AbortController();
    const version = ++generation;
    const options = { organisationId, signal: request.signal };
    loading = true;
    error = '';
    failedAction = retry;
    draw();
    try {
      const commit = await operation(options);
      if (current(version)) commit();
    } catch (failure) {
      if (current(version) && failure.name !== 'AbortError') {
        // Never retain private content after an access or organisation failure.
        if ([401, 403, 409].includes(failure.status) || failure.code === 'organisation_changed') {
          messages = [];
          selected = undefined;
          nextCursor = undefined;
        }
        error = failure.message;
      }
    } finally {
      if (current(version)) { loading = false; draw(); }
    }
    return current(version) && !error;
  }
  async function loadInbox(cursor) {
    selected = undefined;
    if (!cursor) { messages = []; nextCursor = undefined; }
    await run(async options => {
      const result = await api(`/api/email/${provider}/inbox${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, options);
      return () => {
        messages = cursor ? [...new Map([...messages, ...result.messages].map(item => [item.id, item])).values()] : result.messages;
        nextCursor = result.nextCursor;
      };
    }, () => void loadInbox(cursor));
  }
  async function readMessage(id) {
    const completed = await run(async options => {
      const result = await api(`/api/email/${provider}/messages/${encodeURIComponent(id)}`, options);
      return () => { selected = result.message; };
    }, () => void readMessage(id));
    if (completed) root.querySelector('[data-email-subject]')?.focus();
  }
  async function connect() {
    const completed = await run(async options => {
      const result = await api('/connections', options);
      return () => {
        accounts = result.connections.filter(connection => ['google', 'microsoft'].includes(connection.provider)
          && connection.status === 'connected' && mailScope(connection));
        accounts.push({ provider: 'mock', email: 'Estate agency demo' });
        provider = accounts[0]?.provider;
      };
    }, () => void connect());
    if (completed && provider) await loadInbox();
  }
  return {
    reset,
    bind(element, context) {
      reset();
      root = element.querySelector('#email-inbox');
      organisationId = context.organisationId;
      provider = undefined;
      void connect();
    },
  };
}
