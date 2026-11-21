import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** @param {Record<string, any>} env @param {Record<string, any>} state */
export async function verifyWorkspaceScope(env, state) {
  const {
    waitFor, agencyShellEnabled, sha256, receiptPath, policyEnabled, verifierURL,
  } = env;
  const {
    context, runtimeBase, pageErrors, consoleMessages, failedResponses, messageCapture,
    accountLaunch, account, mailbox, message,
  } = state;
  const scopePage = await context.newPage();
  /** @type {Array<Record<string, any>>} */
  const trashPreviewRequests = [];
  /** @type {Array<Record<string, any>>} */
  const folderMutationRequests = [];
  /** @type {Array<Record<string, any>>} */
  const imageRequests = [];
  /** @type {Array<Record<string, any>>} */
  const scopedMailboxActions = [];
  scopePage.on('pageerror', error => { pageErrors.push(error.message); });
  scopePage.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') consoleMessages.push(`${message.type()}: ${message.text()}`);
  });
  scopePage.on('response', response => {
    if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
  });
  await scopePage.route('**/api/dsh-email/mailbox', async route => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    scopedMailboxActions.push(body);
    let value;
    if (body.action === 'accounts') value = {
      accounts: [
        { name: 'old-account', user: 'old@example.test', api: false, incoming: 'imap', trashSupported: true },
        { name: 'new-account', user: 'new@example.test', api: false, incoming: 'imap', trashSupported: true },
      ],
      defaultAccount: 'old-account',
    };
    else if (body.action === 'folders') value = { account: body.account, folders: [{ name: 'Inbox', path: 'INBOX', specialUse: '\\Inbox', subscribed: true }, { name: 'Tenders', path: 'Tenders', specialUse: '', subscribed: true }] };
    else if (body.action === 'list') {
      const subject = body.folder === 'Tenders' ? 'Tenders message' : body.account === 'new-account' ? 'New account message' : 'Old account message';
      value = { account: body.account, folder: body.folder, count: 1, uidValidity: 77, messages: [{ uid: 42, date: '2026-11-12T10:00:00.000Z', from: [{ address: `${body.account}@example.test` }], subject, seen: false, flagged: false, size: 100, hasAttachments: false }], hasMore: false };
    } else if (body.action === 'trashPreview') {
      trashPreviewRequests.push(body);
      value = { id: 'new-account-preview', expires: Date.now() + 60_000, account: body.account, folder: body.folder, target: 'Trash', uidValidity: body.uidValidity, messages: [{ uid: 42, subject: body.folder === 'Tenders' ? 'Tenders message' : 'Old account message' }] };
    } else if (body.action === 'read') {
      const subject = body.folder === 'Tenders' ? 'Tenders message' : 'Old account message';
      value = { uid: 42, date: '2026-11-12T10:00:00.000Z', from: [{ address: `${body.account}@example.test` }], subject, account: body.account, folder: body.folder, to: [{ address: 'agent@example.test' }], cc: [], text: 'Plain mailbox alternative', truncated: false, uidValidity: 77, attachments: [], rich: { nodes: [{ tag: 'p', children: ['Formatted mailbox body'] }, { tag: 'img', image: 0 }, { tag: 'img', image: 1 }], images: [{ id: 'inline-ticket', kind: 'inline', alt: 'Inline signature' }, { id: 'remote-ticket', kind: 'remote', alt: 'Remote newsletter' }], limited: false } };
    } else if (body.action === 'image') {
      imageRequests.push(body);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await route.fulfill({ status: 200, contentType: 'image/png', body: png });
      return;
    } else if (body.action === 'folderPreview') {
      folderMutationRequests.push(body);
      value = { receipt: 'folder-receipt', expires: Date.now() + 90_000, account: body.account, path: body.path, operation: body.operation, count: 2 };
    } else if (body.action === 'folderPurge') {
      folderMutationRequests.push(body);
      value = { ok: true, action: 'purge', path: body.path, count: 2 };
    } else throw new Error(`Unexpected scoped mailbox action: ${String(body.action)}`);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, value }) });
  });
  await scopePage.goto(runtimeBase, { waitUntil: 'domcontentloaded' });
  await scopePage.getByRole('button', { name: 'Email', exact: true }).click();
  await scopePage.getByRole('region', { name: 'Email', exact: true }).waitFor({ state: 'visible' });
  const folderSelect = scopePage.getByRole('combobox', { name: 'Folder', exact: true });
  await folderSelect.waitFor({ state: 'attached' });
  const accountSelect = scopePage.getByRole('combobox', { name: 'Account', exact: true });
  await accountSelect.waitFor({ state: 'visible' });
  assert.equal(await accountSelect.inputValue(), 'old-account', 'The configured default mailbox account was not selected');
  assert.deepEqual(await accountSelect.locator('option').evaluateAll(options => options.map(option => ({ value: option.getAttribute('value'), label: option.textContent }))), [
    { value: 'old-account', label: 'old@example.test' },
    { value: 'new-account', label: 'new@example.test' },
  ], 'The assembled workspace did not expose all configured mailbox accounts');
  await scopePage.waitForTimeout(1_000);
  assert.equal(await scopePage.getByLabel('Select Old account message').count(), 1, `Old mailbox did not render:\n${(await scopePage.locator('body').innerText()).slice(0, 4_000)}\nActions: ${JSON.stringify(scopedMailboxActions)}`);
  await scopePage.getByRole('button', { name: 'Old account message', exact: false }).click();
  await scopePage.getByRole('heading', { name: 'Old account message', exact: true }).waitFor({ state: 'visible' });
  await waitFor('inline mailbox image proxy request', () => imageRequests.length === 1);
  assert.deepEqual(imageRequests, [{ action: 'image', account: 'old-account', folder: 'INBOX', uid: 42, image: 'inline-ticket', allowRemote: false }]);
  assert.equal(await scopePage.locator('img[alt="Remote newsletter"]').count(), 0, 'Remote image loaded before consent');
  await scopePage.getByRole('button', { name: 'Load external images (1)', exact: true }).click();
  await waitFor('consented remote mailbox image proxy request', () => imageRequests.some(request => request.image === 'remote-ticket'));
  assert.deepEqual(imageRequests.find(request => request.image === 'remote-ticket'), { action: 'image', account: 'old-account', folder: 'INBOX', uid: 42, image: 'remote-ticket', allowRemote: true });
  await scopePage.getByRole('img', { name: 'Remote newsletter' }).waitFor({ state: 'visible' });

  await scopePage.getByRole('button', { name: 'Manage folders', exact: true }).click();
  let folderDialog = scopePage.getByRole('dialog', { name: 'Manage folders', exact: true });
  await folderDialog.waitFor({ state: 'visible' });
  await scopePage.keyboard.press('Escape');
  await folderDialog.waitFor({ state: 'hidden' });
  await scopePage.getByRole('button', { name: 'Manage folders', exact: true }).click();
  folderDialog = scopePage.getByRole('dialog', { name: 'Manage folders', exact: true });
  const inboxFolder = folderDialog.locator('li').filter({ hasText: 'INBOX' });
  await inboxFolder.getByText('System folder', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(await inboxFolder.getByRole('button', { name: 'Rename', exact: true }).count(), 0, 'System Inbox exposed a rename action');
  const customFolder = folderDialog.locator('li').filter({ hasText: 'Tenders' });
  await customFolder.getByRole('button', { name: 'Empty', exact: true }).click();
  let folderConfirm = scopePage.getByRole('alertdialog', { name: 'Empty Tenders?', exact: true });
  await folderConfirm.waitFor({ state: 'visible' });
  await scopePage.keyboard.press('Escape');
  await folderConfirm.waitFor({ state: 'hidden' });
  await folderDialog.waitFor({ state: 'visible' });
  await customFolder.getByRole('button', { name: 'Empty', exact: true }).click();
  folderConfirm = scopePage.getByRole('alertdialog', { name: 'Empty Tenders?', exact: true });
  await folderConfirm.getByText('Tenders contains 2 messages.', { exact: true }).waitFor({ state: 'visible' });
  assert.deepEqual(folderMutationRequests, [
    { action: 'folderPreview', account: 'old-account', path: 'Tenders', operation: 'purge' },
    { action: 'folderPreview', account: 'old-account', path: 'Tenders', operation: 'purge' },
  ]);
  await folderConfirm.getByRole('button', { name: 'Confirm empty', exact: true }).click();
  await waitFor('confirmed folder purge request', () => folderMutationRequests.length === 3);
  assert.deepEqual(folderMutationRequests[2], { action: 'folderPurge', account: 'old-account', path: 'Tenders', receipt: 'folder-receipt', confirmed: true });
  await folderDialog.getByRole('button', { name: 'Close folder manager', exact: true }).click();

  await scopePage.getByLabel('Select Old account message').check();
  const moveSelected = scopePage.getByRole('button', { name: 'Move selected to Trash', exact: true });
  assert.equal(await moveSelected.isEnabled(), true);
  await folderSelect.selectOption('Tenders');
  const newAccountCheckbox = scopePage.getByLabel('Select Tenders message');
  await newAccountCheckbox.waitFor({ state: 'visible' });
  assert.equal(await newAccountCheckbox.isChecked(), false);
  assert.equal(await moveSelected.isDisabled(), true, 'The old account UID remained selected after the folder changed');
  await moveSelected.evaluate(element => { if (element instanceof HTMLElement) element.click(); });
  assert.equal(trashPreviewRequests.length, 0, 'A disabled stale selection reached trash preview');
  await newAccountCheckbox.check();
  await moveSelected.click();
  const trashDialog = scopePage.getByRole('alertdialog');
  await trashDialog.getByText('Move 1 selected message from Tenders?', { exact: true }).waitFor({ state: 'visible' });
  await trashDialog.getByText('Tenders message', { exact: true }).waitFor({ state: 'visible' });
  assert.deepEqual(trashPreviewRequests, [{ action: 'trashPreview', account: 'old-account', folder: 'Tenders', uids: [42], uidValidity: 77 }]);
  await trashDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await accountSelect.selectOption('new-account');
  await scopePage.getByLabel('Select New account message').waitFor({ state: 'visible' });
  assert.equal(await folderSelect.inputValue(), 'folder:INBOX', 'Switching account did not reset the folder');
  assert.equal(await moveSelected.isDisabled(), true, 'The old account selection survived an account switch');
  await scopePage.close();

  // A retained contextual capture must not survive a workspace identity
  // change, including when the next account happens to use the same source ID.
  const identityPage = await context.newPage();
  await identityPage.setViewportSize({ width: 1440, height: 960 });
  await identityPage.goto(runtimeBase, { waitUntil: 'domcontentloaded' });
  await identityPage.getByText('Frontend verifier', { exact: true }).first().waitFor({ state: 'visible' });
  const identityCapture = identityPage.getByRole('dialog', { name: 'Add to To-Do' });
  const identityInput = identityCapture.getByRole('textbox', { name: 'To-do' });
  await identityPage.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await identityCapture.waitFor({ state: 'visible' });
  await identityInput.fill('Private draft from the first workspace');
  await identityCapture.getByRole('button', { name: 'Cancel', exact: true }).click();
  state.setFixtureIdentity({ workspaceId: 'frontend-proof-workspace-2', userId: 'frontend-proof-user-2', organisationId: 'frontend-proof-org-2', accountName: 'Frontend verifier 2' });
  const identityReload = identityPage.waitForEvent('load');
  await identityPage.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('dsh-office:refresh-context')));
  await identityReload;
  await identityPage.getByText('Frontend verifier 2', { exact: true }).first().waitFor({ state: 'visible' });
  await identityPage.evaluate(input => globalThis.dispatchEvent(new globalThis.CustomEvent('dsh-office:open-todo-capture', { detail: input })), messageCapture);
  await identityCapture.waitFor({ state: 'visible' });
  assert.equal(await identityInput.inputValue(), messageCapture.title, 'A contextual capture draft crossed a workspace identity change');
  await identityPage.close();
  state.setFixtureIdentity({ workspaceId: 'frontend-proof-workspace', userId: 'frontend-proof-user', organisationId: 'frontend-proof-org', accountName: 'Frontend verifier' });

  assert.deepEqual(pageErrors, [], `Browser page errors: ${pageErrors.join('\n')}`);
  const moduleErrors = consoleMessages.filter(message => /(?:jsx-runtime|invalid hook|react|module not found|cannot find module|referenceerror|typeerror)/iu.test(message));
  assert.deepEqual(moduleErrors, [], `React/module errors: ${moduleErrors.join('\n')}`);
  const policyDenials = consoleMessages.filter(message => /(?:remote-access\/denied|browser product policy denied)/iu.test(message));
  assert.deepEqual(policyDenials, [], `Unexpected browser policy denials: ${policyDenials.join('\n')}`);
  const unexpectedFailedResponses = failedResponses.filter(response => {
    if (/\/sessions\/[^/]+\/property-binding$/u.test(response)) return false;
    // The assembled workspace smoke server does not own the gateway's private
    // draft endpoint. Opening a new agency-shell chat therefore exercises the
    // client's offline fallback and cleanup paths against 404/405 responses.
    if (agencyShellEnabled && /^(?:404|405) .*\/office-drafts\/chat%3A/u.test(response)) return false;
    return true;
  });
  assert.deepEqual(unexpectedFailedResponses, [], `Unexpected failed browser responses: ${unexpectedFailedResponses.join('\n')}`);

  const [verifierSHA256, policySHA256, clientBundleSHA256] = await Promise.all([
    sha256(verifierURL),
    sha256(resolve('runtime/browser-policy.mjs')),
    sha256(resolve('packages/hosted-office/dist/client/index.js')),
  ]);
  const receipt = {
    passed: true,
    createdAt: new Date().toISOString(),
    verifierSHA256,
    policySHA256,
    clientBundleSHA256,
    policyEnabled,
    assembledHarness: true,
    navigation: { hoverPrefetch: true, warmTabDocumentReused: true, inputRetained: true, scrollRetained: true },
    ownedModule: '@dsh-office/frontend',
    sharedReactRuntime: true,
    stagingValidated: false,
    sessionReorder: true,
    accountLaunch: {
      destination: accountLaunch.destination,
      acknowledged: state.isLaunchAcknowledged(),
      persistedSessionOverridden: true,
      conversationCreated: false,
      modelRequested: false,
    },
    views: { email: true, schedules: true, nativeChat: true, todoGlobalCapture: true },
    schedule: { created: true, edited: true, runLocally: true, historyRead: true, deleted: true },
    email: {
      account,
      mailboxMessages: mailbox.messages.length,
      messageRead: message.subject,
      draftPreviewed: true,
      draftDeleted: true,
      draftCopied: true,
      draftScheduledAndCancelled: true,
      emailAttachment: true,
      mailboxSelectionScoped: true,
      folderConfirmationScoped: true,
      remoteImagesRequireConsent: true,
      sendAttempted: true,
      sendSucceeded: false,
      demoReadOnly: true,
      sent: false,
    },
    chat: {
      nativeSessionSelected: true,
      fakeModelCompleted: true,
      valuationSlashCommand: true,
      valuationIntakeResumedAfterPendingQuestion: true,
      todoPrepareAction: true,
      ...(process.env.DSH_VERIFY_TODO_HISTORY === '1' ? { todoHistoryPagingAndMessageJumps: true } : {}),
      firstUseWorkspaceInitialised: true,
      messageFeedbackAddedAndRetracted: true,
      attachmentUploaded: true,
      markdownCopied: true,
      sessionLogDownloaded: true,
      workspaceRenamed: true,
      sessionPinnedAndUnpinned: true,
      sessionArchivedAndRestored: true,
      sessionsReordered: true,
    },
    browser: {
      pageErrors,
      consoleMessages,
      knownFixtureFailures: failedResponses,
      unexpectedFailedResponses,
      policyDenials,
      localIdentityFixture: true,
    },
  };
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt));
}
