import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} composer
 * @param {readonly { method: string; path: string }[]} browserRequests
 */
export async function verifyDocumentPreviewQuotes(page, composer, browserRequests) {
  const previewFilename = 'document-quote-proof.docx';
  const previewRoute = '**/api/document-previews';
  const imageRoute = '**/document-quote-proof.png';
  const quoteText = 'The selected report passage. This sentence stays out of the quote.';
  const secondQuote = 'A second excerpt on a different page.';
  await page.route(previewRoute, route => route.fulfill({
    headers: { 'x-office-organisation': 'frontend-proof-org' },
    json: {
      previewId: 'document-quote-proof', status: 'ready', filename: previewFilename, pageCount: 2,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      converted: true, spreadsheetLayout: false, downloadUrl: '/document-quote-proof.docx',
      pages: [quoteText, secondQuote].map((text, index) => ({
        page: index + 1, width: 600, height: 800, url: '/document-quote-proof.png', text,
      })),
    },
  }));
  await page.route(imageRoute, route => route.fulfill({
    contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAGCAIAAABrW6giAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4jwQYKOUAAO3sR7lDwehJAAAAAElFTkSuQmCC', 'base64'),
  }));
  await page.setViewportSize({ width: 390, height: 844 });
  const question = 'Can you compare the report excerpts?';
  await composer.fill(question);
  const promptsBeforeQuote = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/prompt').length;
  await composer.evaluate((editor, filename) => {
    const sessionId = editor.closest('[data-conversation-session]')?.getAttribute('data-conversation-session');
    if (!sessionId) throw new Error('Document preview proof needs a retained chat');
    editor.ownerDocument.defaultView?.dispatchEvent(new CustomEvent('dsh-office:document-preview', { detail: {
      source: { owner: 'workspace-event', sessionId, eventSeq: 1, index: 0 }, filename,
    } }));
  }, previewFilename);
  const preview = page.getByRole('dialog', { name: previewFilename, exact: true });
  await preview.getByRole('button', { name: 'Select text', exact: true }).click();
  const addQuote = preview.getByRole('button', { name: 'Add to chat', exact: true });
  assert.equal(await addQuote.isEnabled(), false, 'Document quote was available before a selection');
  const excerpts = ['The selected report passage.', secondQuote];
  for (const [index, excerpt] of excerpts.entries()) {
    const pageNumber = index + 1;
    if (index > 0) await preview.getByRole('button', { name: `Page ${pageNumber}`, exact: true }).click();
    await preview.getByRole('article', { name: `Page ${pageNumber} text`, exact: true })
      .locator('.document-preview-reading__text').evaluate((element, length) => {
        const text = element.firstChild;
        if (!text) throw new Error('No document text to select');
        const range = element.ownerDocument.createRange();
        range.setStart(text, 0);
        range.setEnd(text, length);
        const selection = element.ownerDocument.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }, excerpt.length);
    await addQuote.click();
    await preview.getByText(`Page ${pageNumber} excerpt added to the chat draft.`, { exact: true }).waitFor();
  }
  await preview.getByRole('button', { name: 'Close preview', exact: true }).click();
  await preview.waitFor({ state: 'hidden' });
  const quotes = composer.locator('[data-composer-quote]');
  assert.equal(await quotes.count(), 2, 'The excerpts did not become two native draft quotes');
  const citation = await quotes.first().textContent() ?? '';
  assert.ok(citation.includes(previewFilename) && citation.includes('Page 1'), 'The native quote lost its source citation');
  assert.ok(!citation.includes('This sentence stays out of the quote.'), 'The native quote included unselected text');
  assert.match(await composer.innerText(), /Can you compare the report excerpts\?/u);
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/prompt').length,
    promptsBeforeQuote, 'Adding a document quote submitted the chat');
  await composer.fill('');
  await page.unroute(previewRoute);
  await page.unroute(imageRoute);
  await page.setViewportSize({ width: 1440, height: 960 });
}

/** @param {Record<string, any>} env @param {Record<string, any>} state */
export async function verifyWorkspaceChat(env, state) {
  const {
    lifecycle, waitFor, agencyShellEnabled, verifyAgencyMobileShellHeader, webkitBrowser,
    verifyMobilePageHeader, uploadFixture, verifyValuationIntakeResume,
  } = env;
  const {
    page, browserRequests, pageErrors, consoleMessages, failedResponses,
    accountFrame, capturedTodos, historyPages, screenshotDirectory,
  } = state;
  await page.waitForTimeout(1_000);
  const scheduleHeading = page.getByRole('heading', { name: 'Scheduled tasks', exact: true });
  const scheduleButton = page.getByRole('button', { name: 'Scheduled tasks', exact: true });
  const scheduleMarkup = await scheduleButton.evaluate(element => element.outerHTML);
  assert.equal(await scheduleHeading.count(), 1, `Scheduled tasks view did not mount:\n${(await page.locator('body').innerText()).slice(0, 4_000)}\nButton: ${scheduleMarkup}\nPage errors: ${pageErrors.join(' | ')}\nConsole: ${consoleMessages.join(' | ')}`);
  if (agencyShellEnabled) {
    await verifyAgencyMobileShellHeader(
      page,
      page.locator('.dsh-mobile-topbar').getByRole('heading', { name: 'Scheduled tasks', exact: true }),
    );
  } else {
    await verifyMobilePageHeader(page, scheduleHeading);
  }

  await waitFor('native schedule screen in workspace URL', () => new URL(page.url()).searchParams.get('screen') === 'scheduled');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Scheduled tasks', exact: true }).waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).searchParams.get('screen'), 'scheduled', 'Refreshing lost the native scheduled-task screen');
  await page.addStyleTag({ path: resolve('apps/frontend/public/paper-tokens.css') });
  await page.addStyleTag({ path: resolve('apps/frontend/public/office-theme.css') });
  await page.getByTestId('office-schedule-page').getByRole('button', { name: 'New task', exact: true }).click();
  const createTaskPanel = page.locator('aside[aria-label="New scheduled task"]');
  await createTaskPanel.getByText('Send results to', { exact: true }).waitFor({ state: 'visible' });
  await createTaskPanel.getByRole('textbox', { name: 'Name', exact: true }).fill('Frontend schedule proof');
  await createTaskPanel.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Return one brief local fixture response for the assembled schedule proof.');
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-details.png') });
  await createTaskPanel.getByRole('button', { name: 'Next', exact: true }).click();
  await createTaskPanel.getByRole('heading', { name: 'Schedule', exact: true }).waitFor({ state: 'visible' });
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-schedule.png') });
  await createTaskPanel.getByRole('button', { name: 'Details', exact: true }).click();
  assert.equal(await createTaskPanel.getByRole('textbox', { name: 'Name', exact: true }).inputValue(), 'Frontend schedule proof');
  await createTaskPanel.getByRole('button', { name: 'Next', exact: true }).click();
  await createTaskPanel.getByRole('button', { name: 'Create a task', exact: true }).click();
  const taskDetail = page.locator('aside[aria-label="Task details"]');
  await taskDetail.getByRole('heading', { name: 'Frontend schedule proof', exact: true }).waitFor({ state: 'visible' });
  await taskDetail.getByRole('textbox', { name: 'Name', exact: true }).fill('Frontend schedule proof edited');
  await taskDetail.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Return the edited brief local fixture response for the assembled schedule proof.');
  await taskDetail.getByRole('button', { name: 'Next', exact: true }).click();
  const saveSchedule = taskDetail.getByRole('button', { name: 'Save changes', exact: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await waitFor('phone schedule editor to fill the workspace', async () => {
    const bounds = await taskDetail.boundingBox();
    return bounds !== null && bounds.x < 1 && bounds.width >= 389;
  });
  await waitFor('desktop sidebar to clear the agency phone editor', async () => (
    !await page.locator('[data-sidebar-mask] + div').isVisible()
  ));
  assert.equal(await page.locator('.office-schedule__toolbar').isVisible(), false,
    'The phone schedule editor did not replace the list controls');
  const scheduleDetailBounds = await page.locator('.office-schedule__detail-pane').boundingBox();
  const scheduleSaveBounds = await saveSchedule.boundingBox();
  assert(scheduleDetailBounds && scheduleSaveBounds && scheduleSaveBounds.height >= 44
    && scheduleSaveBounds.y + scheduleSaveBounds.height <= scheduleDetailBounds.y + scheduleDetailBounds.height,
  `The phone schedule actions are not persistent 44px controls: ${JSON.stringify({ scheduleDetailBounds, scheduleSaveBounds })}`);
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-editor-mobile.png') });
  await saveSchedule.click();
  await taskDetail.getByRole('heading', { name: 'Frontend schedule proof edited', exact: true }).waitFor({ state: 'visible' });
  if (agencyShellEnabled) {
    const back = page.locator('.dsh-mobile-topbar').getByRole('button', { name: 'Back', exact: true });
    await back.waitFor({ state: 'visible' });
    await back.click();
    await taskDetail.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Frontend schedule proof edited', exact: true }).click();
    await taskDetail.waitFor({ state: 'visible' });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await taskDetail.getByRole('button', { name: 'Scheduled task actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Run now', exact: true }).click();
  await waitFor('native schedule run request', () => browserRequests.some(request => request.method === 'POST' && request.path === '/api/schedule/run'));
  await taskDetail.getByRole('tab', { name: 'Records', exact: true }).click();
  await taskDetail.locator('section[aria-label="Saved delivery record"]').first().waitFor({ state: 'visible', timeout: 60_000 });
  await taskDetail.getByRole('tab', { name: 'Rules', exact: true }).click();
  await waitFor('schedule actions after local delivery', async () => taskDetail.getByRole('button', { name: 'Scheduled task actions', exact: true }).isEnabled());
  await page.setViewportSize({ width: 390, height: 844 });
  await waitFor('phone schedule detail to fill the workspace', async () => {
    const bounds = await taskDetail.boundingBox();
    return bounds !== null && bounds.x < 1 && bounds.width >= 389;
  });
  await taskDetail.getByRole('button', { name: 'Scheduled task actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete task', exact: true }).click();
  const deleteTaskDialog = page.getByRole('dialog', { name: 'Delete this scheduled task?', exact: true });
  await deleteTaskDialog.waitFor({ state: 'visible' });
  await page.waitForTimeout(200);
  const keepSchedule = deleteTaskDialog.getByRole('button', { name: 'Keep scheduled task', exact: true });
  const deleteSchedule = deleteTaskDialog.getByRole('button', { name: 'Delete scheduled task', exact: true });
  const [keepBounds, deleteBounds] = await Promise.all([keepSchedule.boundingBox(), deleteSchedule.boundingBox()]);
  assert(keepBounds && deleteBounds && keepBounds.height >= 44 && deleteBounds.height >= 44,
    `The phone schedule dialog actions are below 44px: ${JSON.stringify({ keepBounds, deleteBounds })}`);
  if (screenshotDirectory) await page.screenshot({ path: resolve(screenshotDirectory, 'schedule-delete-dialog-mobile.png') });
  await deleteSchedule.click();
  await page.getByRole('button', { name: 'Frontend schedule proof edited', exact: true }).waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 960 });

  await page.waitForTimeout(1_000);
  const sessionItems = page.getByRole('treeitem');
  let sessionTexts = await sessionItems.allTextContents();
  if (!sessionTexts.some(text => !text.includes('My workspace'))) {
    await sessionItems.filter({ hasText: 'My workspace' }).click();
    await page.waitForTimeout(500);
    sessionTexts = await sessionItems.allTextContents();
  }
  if (!sessionTexts.some(text => !text.includes('My workspace'))) {
    await page.getByRole('button', { name: agencyShellEnabled ? 'New chat' : 'New task', exact: true }).last().click();
    await page.waitForTimeout(1_000);
    sessionTexts = await sessionItems.allTextContents();
  }
  assert.ok(sessionTexts.some(text => !text.includes('My workspace')), `Native session did not appear in the tree: ${JSON.stringify(sessionTexts)}\n${(await page.locator('body').innerText()).slice(0, 4_000)}`);
  const sessionItem = sessionItems.filter({ hasNotText: 'My workspace' }).last();
  await sessionItem.click();
  const composer = page.getByRole('textbox').last();
  await composer.waitFor({ state: 'visible' });
  await composer.fill('');
  await composer.click();
  await page.keyboard.type('/');
  const slashMenu = page.getByRole('listbox', { name: 'Trigger suggestions' });
  const valuationOption = slashMenu.getByRole('option', { name: /^property-valuation\b/u });
  await valuationOption.waitFor({ state: 'visible' });
  assert.equal(await slashMenu.getByRole('option').count(), 2);
  await slashMenu.getByRole('option', { name: /^help\b/u }).waitFor({ state: 'visible' });
  await valuationOption.click();
  await waitFor('valuation command in the draft', async () => (await composer.textContent())?.trim() === '/property-valuation');
  await page.keyboard.type('Verify the assembled workspace UI with one brief response. SCROLL_TABLE_PROOF VALUATION_SLASH_PROOF');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByText('The local integration test completed successfully.', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
  await page.getByText('The model received the valuation skill instructions.', { exact: true }).waitFor({ state: 'visible' });

  await verifyDocumentPreviewQuotes(page, composer, browserRequests);

  const tableScroll = page.locator('.md-table-wide[tabindex]').last();
  await tableScroll.waitFor({ state: 'visible' });
  const tableGeometry = await tableScroll.evaluate(element => ({
    overflow: globalThis.getComputedStyle(element).overflowX,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  assert.equal(tableGeometry.overflow, 'auto', `Wide chat table cannot scroll without hover: ${JSON.stringify(tableGeometry)}`);
  assert.ok(tableGeometry.scrollWidth > tableGeometry.clientWidth, `Chat table fixture did not overflow: ${JSON.stringify(tableGeometry)}`);
  await tableScroll.focus();
  await page.keyboard.press('ArrowRight');
  await waitFor('keyboard scrolling of a wide chat table', async () => (await tableScroll.evaluate(element => element.scrollLeft)) > 0);
  if (process.env.DSH_CHAT_SCREENSHOT) await page.screenshot({ path: resolve(process.env.DSH_CHAT_SCREENSHOT) });

  const goodResponse = page.getByRole('button', { name: 'Good response', exact: true });
  await goodResponse.last().click();
  const feedbackDialog = page.getByRole('dialog', { name: 'Submit feedback', exact: true });
  await feedbackDialog.getByRole('button', { name: 'Submit', exact: true }).click();
  const removeRating = page.getByRole('button', { name: 'Remove rating', exact: true });
  await removeRating.waitFor({ state: 'visible' });
  assert.equal(await removeRating.getAttribute('aria-pressed'), 'true');
  await removeRating.click();
  await goodResponse.last().waitFor({ state: 'visible' });

  const moreActions = page.getByRole('button', { name: 'More actions', exact: true });
  await moreActions.click();
  await page.getByRole('menuitem', { name: 'Copy Session as Markdown', exact: true }).click();
  await page.getByText('Session copied as Markdown.', { exact: true }).waitFor({ state: 'visible' });
  const markdown = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(markdown, /Verify the assembled workspace UI with one brief response\./u);
  assert.match(markdown, /The local integration test completed successfully\./u);

  await moreActions.click();
  const exportedSessionKey = await sessionItem.getAttribute('data-row-key');
  assert(typeof exportedSessionKey === 'string' && exportedSessionKey.startsWith('session:'), 'The exported conversation had no native session identity');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Download session log', exact: true }).click();
  const downloadDialog = page.getByRole('dialog', { name: 'Session download started', exact: true });
  await downloadDialog.waitFor({ state: 'visible' }).catch(async error => {
    throw new Error(`Session export UI did not complete: ${error instanceof Error ? error.message : String(error)}\n${(await page.locator('body').innerText()).slice(-4_000)}\nRequests: ${JSON.stringify(browserRequests.slice(-30))}\nFailures: ${JSON.stringify(failedResponses.slice(-10))}`);
  });
  const sessionDownload = await downloadPromise;
  const downloadedPath = await sessionDownload.path();
  assert(downloadedPath !== null, 'The session export did not produce a downloaded file');
  assert.equal(sessionDownload.suggestedFilename(), `dsh-session-${exportedSessionKey.slice('session:'.length)}.zip`);
  const downloadedArchive = await readFile(downloadedPath);
  assert(downloadedArchive.length > 0, 'The downloaded session export was empty');
  assert.equal(downloadedArchive.subarray(0, 2).toString('ascii'), 'PK', 'The session export was not a ZIP archive');
  await downloadDialog.getByRole('button', { name: 'Close', exact: true }).last().click();

  if (!webkitBrowser) {
    const uploads = () => browserRequests.filter(({ method, path }) => method === 'POST' && path.endsWith('/uploadFileBinary')).length;
    await page.setViewportSize({ width: 390, height: 844 });
    const microphone = page.getByRole('button', { name: 'Record voice note', exact: true });
    const microphoneBounds = await microphone.boundingBox();
    assert(microphoneBounds && microphoneBounds.width >= 44 && microphoneBounds.height >= 44, 'The native microphone is too small on a phone');
    const uploadCount = uploads();
    await microphone.click();
    const recording = page.getByRole('dialog', { name: 'Record voice note', exact: true });
    const stopRecording = recording.getByRole('button', { name: 'Stop recording', exact: true });
    await stopRecording.waitFor({ state: 'visible' });
    await recording.getByRole('button', { name: 'Cancel', exact: true }).click();
    await recording.waitFor({ state: 'hidden' });
    assert.equal(uploads(), uploadCount, 'Cancelling voice capture uploaded audio');
    await microphone.click();
    await stopRecording.waitFor({ state: 'visible' });
    // Collect audio from Chromium's synthetic input before stopping the native recorder.
    await page.waitForTimeout(300);
    await stopRecording.click();
    const review = page.getByRole('dialog', { name: 'Review voice note', exact: true });
    const playback = review.locator('audio[controls]');
    await playback.waitFor({ state: 'visible' });
    await waitFor('native voice playback', () => playback.evaluate(audio => audio instanceof HTMLAudioElement && audio.readyState >= 1));
    assert.equal(uploads(), uploadCount, 'Voice capture uploaded audio before attachment was confirmed');
    await review.getByRole('button', { name: 'Attach recording', exact: true }).click();
    await page.getByText(/^Voice note .*\.(?:m4a|webm)$/u).waitFor({ state: 'visible' });
    await waitFor('native voice attachment upload', () => uploads() === uploadCount + 1);
    await page.setViewportSize({ width: 1440, height: 960 });
  }

  const chooserEvent = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files', exact: true }).click();
  await (await chooserEvent).setFiles(uploadFixture);
  await page.getByText('frontend-proof.txt', { exact: true }).waitFor({ state: 'visible' });
  await composer.fill('Confirm that the attached local fixture reached the assembled conversation.');
  const sendMessage = page.getByRole('button', { name: 'Send message', exact: true });
  await sendMessage.waitFor({ state: 'visible' });
  await waitFor('attachment upload readiness', async () => sendMessage.isEnabled());
  await sendMessage.click();
  await page.getByText('The local integration test completed successfully.', { exact: true }).nth(1).waitFor({ state: 'visible', timeout: 30_000 });

  let workspaceItem = page.getByRole('treeitem').filter({ hasText: 'My workspace' });
  await workspaceItem.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const renameWorkspaceDialog = page.getByRole('dialog', { name: 'Rename workspace', exact: true });
  await renameWorkspaceDialog.getByRole('textbox', { name: 'Workspace name', exact: true }).fill('Frontend proof workspace');
  await renameWorkspaceDialog.getByRole('button', { name: 'Rename', exact: true }).click();
  workspaceItem = page.getByRole('treeitem').filter({ hasText: 'Frontend proof workspace' });
  await workspaceItem.waitFor({ state: 'visible' });

  const mutableSessionKey = exportedSessionKey;
  let mutableSession = page.locator(`[role="treeitem"][data-row-key="${mutableSessionKey}"]`);
  await mutableSession.hover();
  await mutableSession.getByRole('button', { name: 'Pin session', exact: true }).click();
  await mutableSession.getByRole('button', { name: 'Unpin session', exact: true }).waitFor({ state: 'visible' });
  await mutableSession.getByRole('button', { name: 'Unpin session', exact: true }).click();
  await mutableSession.getByRole('button', { name: 'Pin session', exact: true }).waitFor({ state: 'visible' });
  await mutableSession.getByRole('button', { name: 'Archive session', exact: true }).click();
  await mutableSession.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'undo', exact: true }).click();
  mutableSession = page.locator(`[role="treeitem"][data-row-key="${mutableSessionKey}"]`);
  await mutableSession.waitFor({ state: 'visible' });
  await mutableSession.click();
  await page.getByRole('textbox').last().waitFor({ state: 'visible' });

  /** @param {string} prompt */
  const createCompletedWorkspaceSession = async prompt => {
    const createCount = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
    const previousKey = await page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]').getAttribute('data-row-key');
    await workspaceItem.hover();
    await workspaceItem.getByRole('button', { name: 'New session in Frontend proof workspace', exact: true }).click();
    await waitFor('same-workspace session creation', () => browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length > createCount);
    const selected = page.locator('[role="treeitem"][aria-selected="true"][data-row-key^="session:"]');
    await waitFor('same-workspace session selection', async () => {
      const key = await selected.getAttribute('data-row-key');
      return key !== null && key !== previousKey;
    });
    const composer = page.getByRole('textbox').last();
    await composer.fill(prompt);
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    await waitFor('same-workspace composer readiness', async () => send.isEnabled());
    await send.click();
    await page.getByText('The local integration test completed successfully.', { exact: true }).last().waitFor({ state: 'visible', timeout: 30_000 });
    const key = await selected.getAttribute('data-row-key');
    assert(key?.startsWith('session:'), 'The completed workspace session had no native row key');
    const row = page.locator(`[role="treeitem"][data-row-key="${key}"]`);
    await waitFor('completed reorderable workspace session', async () => row.getAttribute('draggable').then(value => value === 'true'));
    return { key: /** @type {string} */ (key), row };
  };

  await verifyValuationIntakeResume(page, browserRequests, lifecycle.fixturePort, 'Frontend proof workspace');

  // Exercise the real native tool/result projection, card and parent-to-panel
  // intent. The model is a local fixture and the task is created and read via
  // the real To-Do owner on a temporary store; no customer data is involved.
  // The account iframe intentionally remains a
  // minimal host fixture, so its receipt is not proof of task linking.
  const todoProofResponse = await fetch(`http://127.0.0.1:${lifecycle.fixturePort}/fixture/todo-proof`);
  assert(todoProofResponse.ok, 'The local To-Do owner fixture was unavailable');
  const todoProof = /** @type {{ taskId: string }} */ (await todoProofResponse.json());
  const preparedSession = await createCompletedWorkspaceSession('TODO_PREPARE_NATIVE_PROOF');
  const prepareAction = page.getByRole('button', { name: 'Prepare conversation', exact: true });
  await prepareAction.waitFor({ state: 'visible', timeout: 30_000 });
  const promptsBeforePrepare = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/prompt').length;
  await prepareAction.click();
  const todoFrame = page.locator('iframe.dsh-office-account-panel[data-office-section="todo"]');
  await todoFrame.waitFor({ state: 'visible' });
  await waitFor('To-Do prepare intent in account panel', async () => {
    const raw = await todoFrame.contentFrame().locator('body').getAttribute('data-todo-prepare');
    if (!raw) return false;
    const intent = JSON.parse(raw);
    assert.equal(intent.taskId, todoProof.taskId);
    assert.match(intent.requestId, /^[0-9a-f-]{36}$/u);
    return true;
  });
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/prompt').length,
    promptsBeforePrepare, 'Preparing a To-Do conversation sent a prompt');
  if (process.env.DSH_VERIFY_TODO_NAVIGATION === '1' && !agencyShellEnabled) {
    const panels = page.getByRole('navigation', { name: 'Global panels' });
    const todoPanel = panels.getByRole('button', { name: 'To-Do', exact: true });
    const calendarPanel = panels.getByRole('button', { name: 'Calendar', exact: true });
    const targetSession = preparedSession.key.slice('session:'.length);
    // Reserve and commit a real native draft, then simulate navigation away
    // between commit and open. A rejected open must acknowledge the same
    // identity and retain the reservation for an exact retry.
    const openRetry = await todoFrame.contentFrame().locator('body').evaluate(async () => {
      const value = { requestId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
      /** @param {string} type @param {string} expected @param {object} payload */
      const request = (type, expected, payload) => new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); reject(new Error(`${expected} timed out`)); }, 10000);
        /** @param {MessageEvent} event */
        const receive = event => {
          if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== expected
            || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
          clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
        };
        globalThis.addEventListener('message', receive);
        globalThis.parent.postMessage({ type, value: payload }, globalThis.location.origin);
      });
      const prepared = await request('dsh-office:prepare-todo-chat', 'dsh-office:todo-chat-prepared', value);
      if (/** @type {{error?: string}} */ (prepared).error) throw new Error('Native To-Do reservation failed');
      const committed = await request('dsh-office:commit-todo-chat', 'dsh-office:todo-chat-committed', { ...value, prompt: 'Review the prepared task.' });
      if (/** @type {{error?: string}} */ (committed).error) throw new Error('Native To-Do draft commit failed');
      return value;
    });
    // Let the native reservation lease expire, then reacquire the same durable
    // session and recreate its draft using the original request identity.
    await page.waitForTimeout(31_000);
    await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => {
      /** @param {string} type @param {string} expected @param {object} payload */
      const request = (type, expected, payload) => new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); reject(new Error(`${expected} timed out`)); }, 10000);
        /** @param {MessageEvent} event */
        const receive = event => {
          if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== expected
            || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
          clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
        };
        globalThis.addEventListener('message', receive);
        globalThis.parent.postMessage({ type, value: payload }, globalThis.location.origin);
      });
      const expired = await request('dsh-office:open-todo-chat', 'dsh-office:todo-chat-opened', value);
      if (!/** @type {{error?: string}} */ (expired).error) throw new Error('Idle native reservation did not expire');
      const prepared = await request('dsh-office:prepare-todo-chat', 'dsh-office:todo-chat-prepared', value);
      if (/** @type {{error?: string}} */ (prepared).error) throw new Error('Expired reservation could not be reacquired');
      const committed = await request('dsh-office:commit-todo-chat', 'dsh-office:todo-chat-committed', { ...value, prompt: 'Review the prepared task.' });
      if (/** @type {{error?: string}} */ (committed).error) throw new Error('Reacquired draft could not be committed');
    }, openRetry);
    await calendarPanel.click();
    await page.locator('iframe.dsh-office-account-panel[data-office-section="calendar"]:visible').waitFor();
    const openInactive = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), openRetry);
    assert.match(String(/** @type {{ error?: string }} */ (openInactive).error), /could not be opened/iu, 'Inactive To-Do must receive a prompt open failure');
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const openAcknowledgement = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 10000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), openRetry);
    assert.equal(/** @type {{ error?: string }} */ (openAcknowledgement).error, undefined, 'Retry did not acknowledge the same reserved conversation');
    await page.locator('[contenteditable="true"]').filter({ hasText: 'Review the prepared task.' }).waitFor({ state: 'visible', timeout: 10000 });
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const alreadyOpened = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), openRetry);
    assert.match(String(/** @type {{ error?: string }} */ (alreadyOpened).error), /could not be opened/iu, 'A completed conversation reservation remained active');
    const abandonedRetry = await todoFrame.contentFrame().locator('body').evaluate(async () => {
      const value = { requestId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
      return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); reject(new Error('To-Do reservation timed out')); }, 10000);
        /** @param {MessageEvent} event */
        const receive = event => {
          if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-prepared'
            || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
          clearTimeout(timer); globalThis.removeEventListener('message', receive);
          if (event.data.error) reject(new Error('To-Do reservation failed')); else resolvePromise(value);
        };
        globalThis.addEventListener('message', receive);
        globalThis.parent.postMessage({ type: 'dsh-office:prepare-todo-chat', value }, globalThis.location.origin);
      });
    });
    await calendarPanel.click();
    await page.locator('iframe.dsh-office-account-panel[data-office-section="calendar"]:visible').waitFor();
    await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise(undefined); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(undefined);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:abandon-todo-chat', value }, globalThis.location.origin);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), abandonedRetry);
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const abandonedOpen = await todoFrame.contentFrame().locator('body').evaluate(async (_body, value) => new Promise(resolvePromise => {
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise({ error: 'timeout' }); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-chat-opened'
          || event.data?.requestId !== value.requestId || event.data?.sessionId !== value.sessionId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data);
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-chat', value }, globalThis.location.origin);
    }), abandonedRetry);
    assert.match(String(/** @type {{ error?: string }} */ (abandonedOpen).error), /could not be opened/iu, 'An inactive panel failed to abandon its exact reservation');
    await calendarPanel.click();
    await page.locator('iframe.dsh-office-account-panel[data-office-section="calendar"]:visible').waitFor();
    const inactive = await todoFrame.contentFrame().locator('body').evaluate(async (_body, sessionId) => new Promise(resolvePromise => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => { globalThis.removeEventListener('message', receive); resolvePromise('timeout'); }, 5000);
      /** @param {MessageEvent} event */
      const receive = event => {
        if (event.source !== globalThis.parent || event.origin !== globalThis.location.origin || event.data?.type !== 'dsh-office:todo-message-opened' || event.data?.requestId !== requestId) return;
        clearTimeout(timer); globalThis.removeEventListener('message', receive); resolvePromise(event.data.error ?? 'success');
      };
      globalThis.addEventListener('message', receive);
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId, sessionId, sequence: 0 } }, globalThis.location.origin);
    }), targetSession);
    assert.match(String(inactive), /interrupted/u, 'An inactive To-Do panel must get an immediate interrupted response');
    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });

    // Hold one native request after its opening acknowledgement so that the
    // shell's expected and later navigation transitions can be observed.
    const held = await page.evaluate(() => {
      const requestId = crypto.randomUUID();
      const proof = { requestId, opened: false, cancelled: false, statuses: /** @type {string[]} */ ([]) };
      /** @param {Event} event */
      const cancel = event => {
        if ((/** @type {CustomEvent<{requestId?: string}>} */ (event)).detail?.requestId === requestId) proof.cancelled = true;
      };
      globalThis.addEventListener('dsh-office:cancel-chat-message', cancel);
      globalThis.addEventListener('dsh-office:open-chat-message-result', event => {
        const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
        if (value?.requestId === requestId && value.status) proof.statuses.push(value.status);
      });
      Object.assign(globalThis, { __dshHeldTodoJump: proof });
      return requestId;
    });
    await todoFrame.contentFrame().locator('body').evaluate((_body, input) => {
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId: input.requestId, sessionId: input.sessionId, sequence: 0 } }, globalThis.location.origin);
    }, { requestId: held, sessionId: targetSession });
    await waitFor('held message jump opening', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {opened: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.opened)));
    await preparedSession.row.click();
    await todoFrame.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled)), false,
      'The expected switch to the requested conversation cancelled the jump');
    await calendarPanel.click();
    await waitFor('message jump cancellation after later panel navigation', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled))).catch(async error => {
      throw new Error(`${String(error)}\nJump proof: ${JSON.stringify(await page.evaluate(() => (/** @type {Window & {__dshHeldTodoJump?: unknown}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump))}\nVisible frames: ${JSON.stringify(await page.locator('iframe.dsh-office-account-panel:visible').allTextContents())}\nConsole: ${consoleMessages.slice(-20).join(' | ')}`);
    });

    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    const switched = await page.evaluate(() => {
      const requestId = crypto.randomUUID();
      const proof = { requestId, opened: false, cancelled: false };
      globalThis.addEventListener('dsh-office:cancel-chat-message', event => {
        if ((/** @type {CustomEvent<{requestId?: string}>} */ (event)).detail?.requestId === requestId) proof.cancelled = true;
      });
      Object.assign(globalThis, { __dshHeldTodoJump: proof });
      return requestId;
    });
    await todoFrame.contentFrame().locator('body').evaluate((_body, input) => {
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId: input.requestId, sessionId: input.sessionId, sequence: 0 } }, globalThis.location.origin);
    }, { requestId: switched, sessionId: targetSession });
    await waitFor('second held message jump opening', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {opened: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.opened)));
    await preparedSession.row.click();
    await todoFrame.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled)), false,
      'Selecting the requested conversation cancelled the jump');
    await page.locator(`[role="treeitem"][data-row-key="${exportedSessionKey}"]`).click();
    await waitFor('message jump cancellation after a different conversation', () => page.evaluate(() => Boolean((/** @type {Window & {__dshHeldTodoJump?: {cancelled: boolean}}} */ (/** @type {unknown} */ (globalThis))).__dshHeldTodoJump?.cancelled)));

    await todoPanel.click();
    await todoFrame.waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const requestId = crypto.randomUUID();
      Object.assign(globalThis, { __dshAnnouncedTodoJump: requestId });
      Object.assign(globalThis, { __dshHeldTodoJump: { requestId, opened: false, result: 'landed' } });
    });
    const announcedId = await page.evaluate(() => /** @type {Window & {__dshAnnouncedTodoJump: string}} */ (/** @type {unknown} */ (globalThis)).__dshAnnouncedTodoJump);
    await todoFrame.contentFrame().locator('body').evaluate((_body, input) => {
      globalThis.parent.postMessage({ type: 'dsh-office:open-todo-message', value: { requestId: input.requestId, sessionId: input.sessionId, sequence: 0 } }, globalThis.location.origin);
    }, { requestId: announcedId, sessionId: targetSession });
    await waitFor('linked message screen-reader announcement', async () => await page.locator('[data-office-message-announcement][role="status"][aria-live="polite"]').textContent() === 'Linked conversation message opened.');
  }
  await preparedSession.row.click();
  if (process.env.DSH_VERIFY_TODO_HISTORY === '1') {
    // Generate genuine native turns against the local fake model, then reload
    // the shell so the picker must request older persisted session history.
    const sessionId = preparedSession.key.slice('session:'.length);
    const historyPath = `http://127.0.0.1:${lifecycle.fixturePort}/sessions/${encodeURIComponent(sessionId)}/events?offset=0&limit=1000`;
    for (let index = 0; index < 55; index += 1) {
      const marker = `To-Do history proof ${String(index).padStart(2, '0')}`;
      const input = page.getByRole('textbox').last();
      await input.fill(marker);
      const send = page.getByRole('button', { name: 'Send message', exact: true });
      await waitFor('history proof composer ready', async () => send.isEnabled());
      await send.click();
      await waitFor(`persisted history turn ${index}`, async () => {
        const response = await fetch(historyPath);
        if (!response.ok) return false;
        const events = /** @type {Array<{seq: number; type: string; data?: unknown}>} */ (await response.json());
        const message = events.find(event => event.type === 'user/message' && JSON.stringify(event.data).includes(marker));
        return Boolean(message && events.some(event => event.type === 'turn/end' && event.seq > message.seq));
      }, 30_000);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    const historySession = page.locator(`[role="treeitem"][data-row-key="${preparedSession.key}"]`);
    await historySession.waitFor({ state: 'visible' });
    await historySession.click();
    const chatScroll = page.locator('[data-conversation-scroll]').last();
    await chatScroll.waitFor({ state: 'visible' });
    const scrollBefore = await chatScroll.evaluate(element => { element.scrollTop = Math.floor(element.scrollHeight / 2); return element.scrollTop; });
    await page.getByRole('button', { name: 'Add a message to To-Do', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Choose a conversation message' });
    await picker.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Add a message to To-Do', exact: true }).click();
    await picker.waitFor({ state: 'visible' });
    const oldest = picker.getByRole('button', { name: 'You: To-Do history proof 00', exact: true });
    let pages = 0;
    while (!await oldest.isVisible()) {
      assert.ok(pages++ < 50, 'The oldest message could not be reached in the native picker');
      const older = picker.getByRole('button', { name: 'Older messages', exact: true });
      await older.waitFor({ state: 'visible' });
      await waitFor('older message page ready', async () => older.isEnabled());
      await older.click();
      await waitFor('older message page settled', async () => (await picker.getByText('Loading messages…', { exact: true }).count()) === 0);
    }
    assert.ok(pages > 0, 'The native proof did not navigate beyond the first message page');
    assert.ok(historyPages.some(before => before !== null), 'The native picker did not request an older owner page');
    assert.equal(await chatScroll.evaluate(element => element.scrollTop), scrollBefore, 'Paging To-Do messages changed the native chat scroll position');
    await oldest.click();
    const capture = page.getByRole('dialog', { name: 'Add to To-Do' });
    await capture.getByRole('button', { name: 'Add to-do', exact: true }).click();
    await capture.waitFor({ state: 'hidden' });
    const latest = capturedTodos.at(-1);
    assert.equal(latest?.title, 'You: To-Do history proof 00');
    assert.equal(latest?.sources?.[0]?.type, 'message');
    assert.equal(latest?.sources?.[0]?.parentId, sessionId);
    assert.match(latest?.sources?.[0]?.id ?? '', /^\d+$/u);
    const savedEvents = /** @type {Array<{seq: number; type: string; data?: unknown}>} */ (await (await fetch(historyPath)).json());
    const capturedEvent = savedEvents.find(event => String(event.seq) === latest?.sources?.[0]?.id);
    assert.ok(capturedEvent && capturedEvent.type === 'user/message');
    assert.ok(JSON.stringify(capturedEvent.data).includes('To-Do history proof 00'), 'The captured sequence does not identify the selected message');
    const assistantEvent = savedEvents.find(event => event.seq > capturedEvent.seq && event.type === 'assistant/message');
    assert.ok(assistantEvent, 'The oldest test turn did not contain an assistant message');
    const interimAssistant = savedEvents.find(event => event.type === 'assistant/message' && JSON.stringify(event.data).includes('First assistant note before tool call.'));
    assert.ok(interimAssistant, 'The tool-use turn did not persist its interim assistant message');
    // Exercise native Chat's own older-history action before the exact jump.
    const loadEarlier = page.getByRole('button', { name: 'Load earlier', exact: true });
    await loadEarlier.click();
    /** @param {number} sequence */
    const navigateMessage = sequence => page.evaluate(async ({ requestedSession, requestedSequence }) => {
      return new Promise(resolvePromise => {
        const requestId = crypto.randomUUID();
        const timeout = setTimeout(() => { globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise({ status: 'timeout' }); }, 15_000);
        /** @param {Event} event */
        const receive = event => {
          const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
          if (value?.requestId !== requestId || value.status === 'opening') return;
          clearTimeout(timeout); globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(value);
        };
        globalThis.addEventListener('dsh-office:open-chat-message-result', receive);
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId, sessionId: requestedSession, sequence: requestedSequence } }));
      });
    }, { requestedSession: sessionId, requestedSequence: sequence });
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(capturedEvent.seq))).status, 'landed', 'The old user message did not open');
    const target = page.locator('[data-chat-node-key][data-dsh-office-message-target]');
    await target.waitFor({ state: 'visible' });
    assert.match(await target.innerText(), /To-Do history proof 00/u, 'The user message marker selected the wrong chat node');
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(assistantEvent.seq))).status, 'landed', 'The old assistant message did not open');
    await target.waitFor({ state: 'visible' });
    assert.match(await target.innerText(), /The local integration test completed successfully/u, 'The assistant marker selected the wrong chat node');
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(interimAssistant.seq))).status, 'landed', 'The interim assistant message did not open');
    await target.waitFor({ state: 'visible' });
    assert.match(await target.innerText(), /First assistant note before tool call/u, 'The interim assistant marker selected the wrong chat node');
    assert.equal((/** @type {{status: string}} */ (await navigateMessage(49_999))).status, 'unavailable', 'A missing message must not resolve to another chat node');
    const cancelled = await page.evaluate(async ({ requestedSession, sequence }) => {
      return new Promise(resolvePromise => {
        const requestId = crypto.randomUUID();
        /** @type {string[]} */
        const statuses = [];
        /** @param {Event} event */
        const receive = event => {
          const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
          if (value?.requestId === requestId && value.status && value.status !== 'opening') statuses.push(value.status);
        };
        globalThis.addEventListener('dsh-office:open-chat-message-result', receive);
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId, sessionId: requestedSession, sequence } }));
        globalThis.dispatchEvent(new CustomEvent('dsh-office:cancel-chat-message', { detail: { requestId } }));
        setTimeout(() => { globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(statuses); }, 300);
      });
    }, { requestedSession: sessionId, sequence: capturedEvent.seq });
    assert.deepEqual(cancelled, ['interrupted'], 'A cancelled jump must not land or issue another terminal result');
    const superseded = await page.evaluate(async ({ requestedSession, firstSequence, secondSequence }) => {
      return new Promise(resolvePromise => {
        const firstId = crypto.randomUUID(); const secondId = crypto.randomUUID();
        /** @type {Record<string, string>} */
        const statuses = {};
        const timeout = setTimeout(() => { globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(statuses); }, 15_000);
        /** @param {Event} event */
        const receive = event => {
          const value = /** @type {CustomEvent<{requestId?: string; status?: string}>} */ (event).detail;
          if (!value.requestId || !value.status || value.status === 'opening' || (value.requestId !== firstId && value.requestId !== secondId)) return;
          statuses[value.requestId === firstId ? 'first' : 'second'] = value.status;
          if (statuses.first && statuses.second) { clearTimeout(timeout); globalThis.removeEventListener('dsh-office:open-chat-message-result', receive); resolvePromise(statuses); }
        };
        globalThis.addEventListener('dsh-office:open-chat-message-result', receive);
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId: firstId, sessionId: requestedSession, sequence: firstSequence } }));
        globalThis.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId: secondId, sessionId: requestedSession, sequence: secondSequence } }));
      });
    }, { requestedSession: sessionId, firstSequence: capturedEvent.seq, secondSequence: assistantEvent.seq });
    assert.deepEqual(superseded, { first: 'superseded', second: 'landed' }, 'A newer jump must safely supersede the earlier one');
  }
  const reorderFirst = await createCompletedWorkspaceSession('Create the first local session for the native reorder proof.');
  const reorderSecond = await createCompletedWorkspaceSession('Create the second local session for the native reorder proof.');
  const renderedReorderFacts = await page.evaluate(([firstKey, secondKey]) => {
    /** @param {string} key */
    const describe = key => {
      const row = globalThis.document.querySelector(`[data-row-key="${key}"]`);
      const ancestors = [];
      let node = row?.parentElement ?? null;
      /** @type {string | null} */
      let groupKey = null;
      while (node !== null && ancestors.length < 8) {
        const header = node.querySelector(':scope [data-row-key^="workspace:"]');
        ancestors.push({
          tag: node.tagName.toLowerCase(),
          className: typeof node.className === 'string' ? node.className : '',
          directRowKeys: [...node.children].map(child => child.getAttribute('data-row-key')).filter(value => value !== null),
        });
        if (header !== null) {
          groupKey = header.getAttribute('data-row-key');
          break;
        }
        node = node.parentElement;
      }
      return { key, groupKey, ancestors };
    };
    const first = globalThis.document.querySelector(`[data-row-key="${firstKey}"]`);
    const second = globalThis.document.querySelector(`[data-row-key="${secondKey}"]`);
    return {
      first: describe(firstKey),
      second: describe(secondKey),
      firstBeforeSecond: first !== null && second !== null
        && Boolean(first.compareDocumentPosition(second) & 4),
    };
  }, [reorderFirst.key, reorderSecond.key]);
  assert(renderedReorderFacts.first.groupKey?.startsWith('workspace:'), `The first reorder fixture had no rendered workspace group: ${JSON.stringify(renderedReorderFacts)}`);
  assert.equal(renderedReorderFacts.second.groupKey, renderedReorderFacts.first.groupKey, `Reorder fixtures were not members of one rendered workspace group: ${JSON.stringify(renderedReorderFacts)}`);
  await reorderFirst.row.hover();
  await reorderFirst.row.getByRole('button', { name: 'Pin session', exact: true }).waitFor({ state: 'visible' });
  await reorderSecond.row.hover();
  await reorderSecond.row.getByRole('button', { name: 'Pin session', exact: true }).waitFor({ state: 'visible' });
  const dragSource = renderedReorderFacts.firstBeforeSecond ? reorderSecond : reorderFirst;
  const dragTarget = renderedReorderFacts.firstBeforeSecond ? reorderFirst : reorderSecond;
  await dragSource.row.dragTo(dragTarget.row, { targetPosition: { x: 10, y: 2 } });
  await waitFor('native same-workspace row order', async () => {
    return page.evaluate(([sourceKey, targetKey]) => {
      const source = globalThis.document.querySelector(`[data-row-key="${sourceKey}"]`);
      const target = globalThis.document.querySelector(`[data-row-key="${targetKey}"]`);
      return source !== null && target !== null
        && Boolean(source.compareDocumentPosition(target) & 4);
    }, [dragSource.key, dragTarget.key]);
  });
  await reorderSecond.row.click();
  await page.getByRole('textbox').last().waitFor({ state: 'visible' });
  await waitFor('native chat clears account URL', () => !new URL(page.url()).searchParams.has('screen'));
  const sessionCreatesBeforeSavedLayoutLaunch = browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length;
  const modelRequestsBeforeSavedLayoutLaunch = browserRequests.filter(request => request.method === 'POST' && request.path.endsWith('/messages')).length;
  state.setLaunch('frontend-proof-saved-session-launch');
  await page.evaluate(() => {
    const url = new URL(globalThis.location.href);
    url.searchParams.set('screen', 'calendar');
    globalThis.history.replaceState(globalThis.history.state, '', url);
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await accountFrame.waitFor({ state: 'visible' });
  const savedLayoutFrameSource = await accountFrame.getAttribute('src');
  assert(savedLayoutFrameSource, 'The saved-session account destination panel had no source URL');
  assert.equal(new URL(savedLayoutFrameSource).hash, '#work/files', 'A persisted native session overrode the exact account destination');
  assert.equal(new URL(page.url()).searchParams.get('screen'), 'work/files', 'A stale URL overrode the explicit server launch');
  await accountFrame.contentFrame().getByText('#work/files', { exact: true }).waitFor({ state: 'visible' });
  assert.equal(state.isLaunchAcknowledged(), true, 'The account launch over a persisted native session was not acknowledged');
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path === '/api/session/create').length, sessionCreatesBeforeSavedLayoutLaunch,
    'The account launch over a persisted native session created a conversation');
  assert.equal(browserRequests.filter(request => request.method === 'POST' && request.path.endsWith('/messages')).length, modelRequestsBeforeSavedLayoutLaunch,
    'The account launch over a persisted native session made a model request');
  const persistedSource = page.locator(`[role="treeitem"][data-row-key="${dragSource.key}"]`);
  const searchSessions = page.getByRole('button', { name: 'Search sessions', exact: true });
  await waitFor('workspace browser after reload', async () => await persistedSource.isVisible() || await searchSessions.isVisible());
  if (!await persistedSource.isVisible()) {
    await searchSessions.click();
    const searchInput = page.getByPlaceholder('Search session names', { exact: true });
    await searchInput.waitFor({ state: 'visible' });
    await searchInput.press('Escape');
  }
  await waitFor('persisted native Manual session order', async () => {
    return page.evaluate(([sourceKey, targetKey]) => {
      const source = globalThis.document.querySelector(`[data-row-key="${sourceKey}"]`);
      const target = globalThis.document.querySelector(`[data-row-key="${targetKey}"]`);
      return source !== null && target !== null
        && Boolean(source.compareDocumentPosition(target) & 4);
    }, [dragSource.key, dragTarget.key]);
  });

  return state;
}

