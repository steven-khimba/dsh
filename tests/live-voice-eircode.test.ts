import { describe, expect, it, vi } from 'vitest';
import { propertyPriceRegisterSourceUrl } from '../apps/gateway/src/property-price-register-snapshot.js';
import { activeTurn, baseConnection } from './live-voice-gateway-fixture.js';

const asr = (itemId: string, text: string) => JSON.stringify({
  type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, content_index: 0, transcript: text,
});

describe('live voice Eircode address confirmation', () => {
  const workspaceDone = (args: Record<string, unknown>) => JSON.stringify({
    type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
      id: 'tool-item', type: 'function_call', call_id: 'call-eircode', name: 'ask_reagent_workspace',
      arguments: JSON.stringify(args),
    }] },
  });
  const address = '12 Example Road, Kildare';
  const addressDatabase = () => ({ prepare: vi.fn(() => ({ bind: vi.fn(() => ({
    first: vi.fn(async () => ({ address, source: 'openstreetmap', details_json: '{}', verified_at: 1000 })),
  })) })) });

  it.each([
    { eircode: 'W910Y04D', request: 'Check if the earlier valuation finished.' },
    { eircode: 'W91YBBB', request: 'Look up this property address.' },
    { request: 'Check the previous valuation at Eircode W910Y04D.' },
  ])('asks only for the suffix when the routing key was clear', async args => {
    const send = vi.fn();
    const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }), send });
    connection.receiveProvider(asr('user-one', 'W nine one'));
    connection.receiveProvider(workspaceDone(args));
    await connection.activeTurn.toolWork;
    const output = JSON.parse(provider.send.mock.calls[0]![0]);
    expect(JSON.parse(output.item.output)).toMatchObject({
      eircodeCorrection: 'I heard W 9 1. Could you repeat the last four characters, one at a time?',
    });
    expect(runtime.turn).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'working' }));
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it.each([
    { eircode: 'w91 yo 4d', request: 'Prepare a valuation.' },
    { request: 'Prepare a valuation for Eircode W91 YO4D.' },
  ])('reads back the exact address before starting valuation intake or workspace work', async args => {
    const { browser, connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
    const bind = vi.fn((_eircode: string) => ({
      first: vi.fn(async () => ({
        address: '12 Example Road, Kildare', source: 'openstreetmap', details_json: '{}', verified_at: 1000,
      })),
    }));
    connection.options.env = { FILES: { get: vi.fn(async () => null) }, DB: { prepare: vi.fn(() => ({ bind })) } };
    connection.receiveProvider(asr('user-one', 'W nine one Y zero four D for Delta'));
    connection.receiveProvider(workspaceDone(args));
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
    const output = JSON.parse(provider.send.mock.calls[0]![0]);
    expect(JSON.parse(output.item.output)).toMatchObject({
      validatedEircode: 'W91 Y04D', verifiedAddress: '12 Example Road, Kildare',
    });
    const { instructions } = JSON.parse(provider.send.mock.calls[1]![0]).response;
    expect(instructions).toContain('The address I found is 12 Example Road, Kildare. Is that the correct property?');
    expect(instructions).not.toContain('W91 Y04D');
    expect(bind.mock.calls[0]?.[0]).toBe('W91Y04D');
    expect(browser.send).not.toHaveBeenCalledWith(expect.stringContaining('address_review'));
    expect(runtime.turn).not.toHaveBeenCalled();
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('asks for the address when a valid code ending in zero has no match', async () => {
    const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
    const get = vi.fn(async () => ({
      body: new Response(JSON.stringify({
        version: 2, snapshotId: 'a'.repeat(64), sourceUrl: propertyPriceRegisterSourceUrl,
        sourceLastModified: null, refreshedAt: '2026-11-26T00:00:00.000Z', records: 1, shards: {}, eircodeShards: {},
      })).body,
    }));
    connection.options.env = { FILES: { get } };
    connection.receiveProvider(asr('user-one', 'W91 Y040'));
    connection.receiveProvider(workspaceDone({ eircode: 'W91 YO40', request: 'Prepare a valuation.' }));
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
    const output = JSON.parse(provider.send.mock.calls[0]![0]);
    expect(JSON.parse(output.item.output)).toMatchObject({ validatedEircode: 'W91 Y040', addressLookupStatus: 'no_match' });
    expect(JSON.parse(provider.send.mock.calls[1]![0]).response.instructions).toContain('What’s the full street address of the property?');
    expect(get).toHaveBeenCalledOnce();
    expect(runtime.turn).not.toHaveBeenCalled();
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('asks for the address when confirmation reaches its deadline', async () => {
    vi.useFakeTimers();
    try {
      const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
      const get = vi.fn(() => new Promise(() => {}));
      connection.options.env = { FILES: { get } };
      connection.receiveProvider(asr('user-one', 'W91 Y04D'));
      connection.receiveProvider(workspaceDone({ eircode: 'W91 Y04D' }));
      await vi.advanceTimersByTimeAsync(2_999);
      expect(get).toHaveBeenCalledOnce();
      expect(provider.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const output = JSON.parse(provider.send.mock.calls[0]![0]);
      expect(JSON.parse(output.item.output)).toMatchObject({ validatedEircode: 'W91 Y04D', addressLookupStatus: 'timed_out' });
      expect(JSON.parse(provider.send.mock.calls[1]![0]).response.instructions).toContain('What’s the full street address of the property?');
      expect(runtime.turn).not.toHaveBeenCalled();
      clearTimeout(connection.activeTurn?.responseTimer);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an interrupted Eircode lookup so a correction can be heard immediately', async () => {
    const { connection, provider } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
    const get = vi.fn(() => new Promise(() => {}));
    connection.options.env = { FILES: { get } };
    connection.receiveProvider(asr('user-one', 'W91 Y04D'));
    connection.receiveProvider(workspaceDone({ eircode: 'W91 Y04D' }));
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    const turn = connection.activeTurn;
    connection.interrupt(0, true);
    await turn.toolWork;
    expect(turn.addressLookup.signal.aborted).toBe(true);
    expect(connection.activeTurn).toBeUndefined();
    expect(connection.detachedToolWork.size).toBe(0);
    expect(provider.send).toHaveBeenCalledOnce();
    expect(JSON.parse(JSON.parse(provider.send.mock.calls[0]![0]).item.output)).toEqual({ status: 'interrupted' });
  });

  it('passes the checked Eircode to the workspace for follow-up work', async () => {
    const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
    connection.confirmedProperty = { eircode: 'W91 Y04D', address };
    runtime.turn.mockResolvedValue({ text: 'A verified result.' });
    connection.receiveProvider(asr('user-one', 'Please prepare the valuation.'));
    connection.receiveProvider(workspaceDone({ eircode: 'W91 YO4D', request: 'Prepare a valuation.' }));
    await connection.activeTurn.toolWork;
    expect(runtime.turn).toHaveBeenCalledExactlyOnceWith({
      voiceId: 'voice-test', turnId: 'commit-one', text: 'Eircode: W91 Y04D. Prepare a valuation.',
      signal: expect.any(AbortSignal),
    });
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('recovers the final letter from the same audio item when the model drops it', async () => {
    const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
    const database = addressDatabase();
    connection.options.env = { FILES: { get: vi.fn(async () => null) }, DB: database };
    connection.receiveProvider(workspaceDone({ eircode: 'W91 Y04' }));
    connection.receiveProvider(asr('other-item', 'W91 Y040'));
    connection.receiveProvider(asr('user-one', 'W nine one Y zero four D for Delta'));
    await connection.activeTurn.toolWork;
    expect(database.prepare).toHaveBeenCalledOnce();
    const output = JSON.parse(provider.send.mock.calls[0]![0]);
    expect(JSON.parse(output.item.output)).toMatchObject({ verifiedAddress: address, validatedEircode: 'W91 Y04D' });
    expect(runtime.turn).not.toHaveBeenCalled();
    await connection.close(false);
  });

  it('requires a model-only read-back and ignores a transcript that arrives after the decision', async () => {
    vi.useFakeTimers();
    try {
      const { connection, provider } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
      const database = addressDatabase();
      connection.options.env = { FILES: { get: vi.fn(async () => null) }, DB: database };
      connection.receiveProvider(workspaceDone({ eircode: 'W91 Y04D' }));
      await vi.advanceTimersByTimeAsync(400);
      expect(JSON.parse(provider.send.mock.calls[1]![0]).response.instructions).toContain('Is that the correct Eircode?');
      connection.receiveProvider(asr('user-one', 'W91 Y040'));
      expect(database.prepare).not.toHaveBeenCalled();
      await connection.close(false);
    } finally { vi.useRealTimers(); }
  });

  it('leaves the verified address unset when credible complete candidates disagree', async () => {
    const { connection, provider } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }) });
    const database = addressDatabase();
    connection.options.env = { FILES: { get: vi.fn(async () => null) }, DB: database };
    connection.receiveProvider(asr('user-one', 'W91 Y04D'));
    connection.receiveProvider(workspaceDone({ eircode: 'W91 Y040' }));
    await connection.activeTurn.toolWork;
    expect(JSON.parse(provider.send.mock.calls[1]![0]).response.instructions).toContain('the last character');
    expect(database.prepare).not.toHaveBeenCalled();
    expect(connection.confirmedProperty).toBeUndefined();
    await connection.close(false);
  });

  it('accepts only one typed Eircode for the current offer and ignores an earlier intake', async () => {
    const { browser, connection, runtime } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
    const database = addressDatabase();
    connection.options.env = { FILES: { get: vi.fn(async () => null) }, DB: database };
    const old = connection.startPropertyIntake();
    const intake = connection.startPropertyIntake();
    intake.tool('one', 'W91Y04', undefined);
    intake.tool('two', 'W91Y04', undefined);
    expect(browser.send).toHaveBeenCalledWith(JSON.stringify({ type: 'eircode_recovery', intakeId: intake.id, available: true }));
    const submit = (intakeId: string) => connection.receive({ data: JSON.stringify({ type: 'eircode_submit', intakeId, eircode: 'W91 Y04D' }) });
    await submit(old.id);
    expect(database.prepare).not.toHaveBeenCalled();
    await Promise.all([submit(intake.id), submit(intake.id)]);
    await vi.waitFor(() => expect(connection.lastCheckedProperty?.eircode).toBe('W91 Y04D'));
    expect(database.prepare).toHaveBeenCalledOnce();
    expect(connection.confirmedProperty).toBeUndefined();
    expect(runtime.turn).not.toHaveBeenCalled();
    await connection.close(false);
  });

  it('keeps the Eircode controls usable after invalid or capacity-limited submissions', async () => {
    const { browser, connection, provider } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
    const intake = connection.startPropertyIntake();
    intake.tool('one', 'W91Y04', undefined);
    intake.tool('two', 'W91Y04', undefined);
    const submit = (eircode: string) => connection.receive({
      data: JSON.stringify({ type: 'eircode_submit', intakeId: intake.id, eircode }),
    });
    await submit('W91 Y04');
    expect(browser.send).toHaveBeenLastCalledWith(JSON.stringify({
      type: 'eircode_recovery', intakeId: intake.id, available: true,
      message: 'Enter all seven Eircode characters, or give the street address.',
    }));
    connection.committedTurns = 64;
    await submit('W91 Y04D');
    expect(browser.send).toHaveBeenLastCalledWith(JSON.stringify({
      type: 'eircode_recovery', intakeId: intake.id, available: true,
      message: 'This call has reached its turn limit. End it to start a new call.',
    }));
    expect(provider.send).not.toHaveBeenCalled();
    await connection.close(false);
  });

  it('admits only the first explicit typed-or-address recovery decision', async () => {
    const { connection, provider } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
    const intake = connection.startPropertyIntake();
    intake.tool('one', 'W91Y04', undefined);
    intake.tool('two', 'W91Y04', undefined);

    await Promise.all([
      connection.receive({ data: JSON.stringify({ type: 'eircode_submit', intakeId: intake.id, eircode: 'W91 Y04D' }) }),
      connection.receive({ data: JSON.stringify({ type: 'eircode_recovery_decline', intakeId: intake.id }) }),
    ]);

    const decisions = [connection.activeTurn, ...connection.queuedTurns]
      .filter(turn => turn?.eircodeIntakeId === intake.id && (turn.typedEircode !== undefined || turn.addressFallback === true));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ typedEircode: 'W91Y04D' });
    expect(provider.send.mock.calls.map(([message]) => JSON.parse(message)).filter(message => message.type === 'conversation.item.create'))
      .toHaveLength(1);
    await connection.close(false);
  });

  it('drains but discards a focused commit acknowledged after its focus timeout and typed recovery', async () => {
    vi.useFakeTimers();
    const { browser, connection, provider } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
    const intake = connection.startPropertyIntake();
    intake.tool('one', 'W91Y04', undefined);
    intake.tool('two', 'W91Y04', undefined);
    connection.captureEircode({ type: 'focus_capture', intakeId: intake.id, action: 'begin' });
    connection.focusedCapture.cleared();
    connection.focusedCapture.updated(false);
    connection.focusedCapture.audio(4_800);
    connection.bufferedAudio = true;
    connection.focusedCapture.end();
    const focusedCommit = connection.pendingCommits[0];
    const acknowledge = vi.spyOn(focusedCommit, 'acknowledge');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(connection.focusedCapture.blocksAutomaticInput).toBe(true);

    await connection.receive({ data: JSON.stringify({ type: 'eircode_submit', intakeId: intake.id, eircode: 'W91 Y04D' }) });
    connection.captureEircode({ type: 'focus_capture', intakeId: intake.id, action: 'begin' });
    expect(browser.send).toHaveBeenLastCalledWith(JSON.stringify({
      type: 'focus_capture', intakeId: intake.id, state: 'unavailable',
    }));
    connection.receiveProvider(asr('late-focused-item', 'W nine one Y zero four zero'));
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'late-focused-item' }));

    expect(acknowledge).toHaveBeenCalledOnce();
    expect(connection.pendingCommits).toHaveLength(0);
    expect(connection.committedTurns).toBe(1);
    expect(connection.commitItems.has('late-focused-item')).toBe(true);
    expect(connection.queuedTurns.some((turn: { itemId: string }) => turn.itemId === 'late-focused-item')).toBe(false);
    expect(connection.activeTurn).toMatchObject({ typedEircode: 'W91Y04D' });
    expect(provider.send.mock.calls.map(([message]) => JSON.parse(message)).filter(message => message.type === 'response.create'))
      .toHaveLength(0);
    await connection.close(false);
    vi.useRealTimers();
  });

  it('drains a rejected focused commit without failing after its focus timeout and typed recovery', async () => {
    vi.useFakeTimers();
    const { browser, connection } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
    const intake = connection.startPropertyIntake();
    intake.tool('one', 'W91Y04', undefined);
    intake.tool('two', 'W91Y04', undefined);
    connection.captureEircode({ type: 'focus_capture', intakeId: intake.id, action: 'begin' });
    connection.focusedCapture.cleared();
    connection.focusedCapture.updated(false);
    connection.focusedCapture.audio(4_800);
    connection.bufferedAudio = true;
    connection.focusedCapture.end();
    const focusedCommit = connection.pendingCommits[0];
    const acknowledge = vi.spyOn(focusedCommit, 'acknowledge');
    await vi.advanceTimersByTimeAsync(1_500);

    await connection.receive({ data: JSON.stringify({ type: 'eircode_submit', intakeId: intake.id, eircode: 'W91 Y04D' }) });
    connection.receiveProvider(JSON.stringify({
      type: 'error', error: { event_id: focusedCommit.id, code: 'input_audio_buffer_commit_empty' },
    }));

    expect(acknowledge).toHaveBeenCalledOnce();
    expect(connection.pendingCommits).toHaveLength(0);
    expect(connection.committedTurns).toBe(1);
    expect(connection.activeTurn).toMatchObject({ typedEircode: 'W91Y04D' });
    expect(browser.send).not.toHaveBeenCalledWith(expect.stringContaining('I could not process that audio'));
    connection.focusedCapture.cleared();
    connection.focusedCapture.updated(true);
    expect(connection.focusedCapture.blocksAutomaticInput).toBe(false);
    await connection.close(false);
    vi.useRealTimers();
  });

  it('suppresses late ASR after a focused commit was acknowledged but typed recovery won', async () => {
    const { connection, provider } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
    const intake = connection.startPropertyIntake();
    intake.tool('one', 'W91Y04', undefined);
    intake.tool('two', 'W91Y04', undefined);
    connection.captureEircode({ type: 'focus_capture', intakeId: intake.id, action: 'begin' });
    connection.focusedCapture.cleared();
    connection.focusedCapture.updated(false);
    connection.focusedCapture.audio(4_800);
    connection.bufferedAudio = true;
    connection.focusedCapture.end();

    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'acknowledged-focused-item' }));
    expect(connection.scopedCommitItems.has('acknowledged-focused-item')).toBe(true);
    await connection.receive({ data: JSON.stringify({ type: 'eircode_submit', intakeId: intake.id, eircode: 'W91 Y04D' }) });
    connection.receiveProvider(asr('acknowledged-focused-item', 'W nine one Y zero four zero'));
    await connection.scopedCommits;

    expect(connection.committedTurns).toBe(1);
    expect(connection.activeTurn).toMatchObject({ typedEircode: 'W91Y04D' });
    expect(connection.queuedTurns.some((turn: { itemId: string }) => turn.itemId === 'acknowledged-focused-item')).toBe(false);
    expect(provider.send.mock.calls.map(([message]) => JSON.parse(message)).filter(message => message.type === 'response.create'))
      .toHaveLength(0);
    await connection.close(false);
  });

  it('aborts a focused lookup before it can override a later typed Eircode', async () => {
    const { connection, provider } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
    const staleAddress = { address: '1 Stale Road, Kildare', source: 'test', details_json: '{}', verified_at: 1 };
    const winningAddress = { ...staleAddress, address: '2 Winning Road, Kildare' };
    let resolveStale!: (value: typeof staleAddress) => void;
    const deferred = new Promise<typeof staleAddress>(resolve => { resolveStale = resolve; });
    const first = vi.fn().mockImplementationOnce(() => deferred).mockResolvedValue(winningAddress);
    connection.options.env = { FILES: { get: vi.fn(async () => null) }, DB: {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })),
    } };
    const intake = connection.startPropertyIntake();
    intake.tool('one', 'W91Y04', undefined);
    intake.tool('two', 'W91Y04', undefined);
    connection.captureEircode({ type: 'focus_capture', intakeId: intake.id, action: 'begin' });
    connection.focusedCapture.cleared();
    connection.focusedCapture.updated(false);
    connection.focusedCapture.audio(4_800);
    connection.bufferedAudio = true;
    connection.focusedCapture.end();
    connection.receiveProvider(asr('focused-lookup', 'W nine one Y zero four D for Delta'));
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'focused-lookup' }));
    await connection.scopedCommits;
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
    const staleTurn = connection.activeTurn;
    const staleLookup = staleTurn.addressLookup;

    await connection.receive({ data: JSON.stringify({
      type: 'eircode_submit', intakeId: intake.id, eircode: 'W91 Y04E',
    }) });
    await vi.waitFor(() => expect(connection.lastCheckedProperty).toEqual({
      eircode: 'W91 Y04E', address: winningAddress.address,
    }));

    expect(staleLookup.signal.aborted).toBe(true);
    expect(staleTurn.items).toEqual([]);
    expect(connection.contextTurns.flat()).not.toContain('focused-lookup');
    resolveStale(staleAddress);
    await Promise.resolve();
    expect(connection.lastCheckedProperty?.address).toBe(winningAddress.address);
    const responses = provider.send.mock.calls.map(([message]) => JSON.parse(message))
      .filter(message => message.type === 'response.create');
    expect(responses.at(-1)?.response.input).not.toContainEqual({ type: 'item_reference', id: 'focused-lookup' });
    await connection.close(false);
  });

  it('preserves hands-free speech while a superseded focused callback is still outstanding', async () => {
    vi.useFakeTimers();
    try {
      const { connection } = baseConnection({ supportsFocusedCapture: true, serverTurns: true });
      const intake = connection.startPropertyIntake();
      intake.tool('one', 'W91Y04', undefined);
      intake.tool('two', 'W91Y04', undefined);
      connection.captureEircode({ type: 'focus_capture', intakeId: intake.id, action: 'begin' });
      connection.focusedCapture.cleared();
      connection.focusedCapture.updated(false);
      connection.focusedCapture.audio(4_800);
      connection.bufferedAudio = true;
      connection.focusedCapture.end();
      await vi.advanceTimersByTimeAsync(1_500);
      await connection.receive({ data: JSON.stringify({
        type: 'eircode_submit', intakeId: intake.id, eircode: 'W91 Y04D',
      }) });
      connection.focusedCapture.cleared();
      connection.focusedCapture.updated(true);

      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'hands-free-item' }));
      connection.receiveProvider(asr('hands-free-item', 'Tell me about the viewing.'));
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: 'hands-free-item' }));
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'hands-free-item' }));
      expect(connection.focusedCommitScope.hasRetired).toBe(true);
      expect(connection.commitItems.has('hands-free-item')).toBe(true);

      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'retired-focused-item' }));
      expect(connection.focusedCommitScope.hasRetired).toBe(false);
      await connection.scopedCommits;
      await connection.close(false);
    } finally { vi.useRealTimers(); }
  });

  async function addressReviewCall() {
    const { browser, connection, provider, runtime } = baseConnection({
      activeTurn: activeTurn({ responseId: 'response-one' }),
      supportsAddressReview: true,
      serverTurns: true,
    });
    connection.options.env = { FILES: { get: vi.fn(async () => null) }, DB: addressDatabase() };
    const readMessages = () => provider.send.mock.calls.map(([message]) => JSON.parse(message));
    const clientEvents = () => browser.send.mock.calls.flatMap(([event]) => typeof event === 'string' ? [JSON.parse(event)] : []);
    const pressAddress = (id: string, choice: 'confirm' | 'correct') => connection.receive({
      data: JSON.stringify({ type: 'address_choice', addressReviewId: id, addressChoice: choice }),
    });
    connection.receiveProvider(asr('user-one', 'W91 Y04D'));
    connection.receiveProvider(workspaceDone({ eircode: 'W91 Y04D', request: 'Prepare a valuation.' }));
    await vi.waitFor(() => expect(clientEvents()).toContainEqual({
      type: 'address_review', addressReview: { id: expect.any(String), address },
    }));
    const { id } = clientEvents().find(event => event.type === 'address_review').addressReview;
    const workflowResult = readMessages().find(message => message.item?.type === 'function_call_output');
    expect(JSON.parse(workflowResult.item.output)).toMatchObject({ verifiedAddress: address, addressReviewOnScreen: true });
    const previous = readMessages().find(message => message.type === 'response.create');
    expect(previous.response.instructions).toContain('Is that the correct property?');
    const finishPrevious = () => {
      connection.receiveProvider(JSON.stringify({
        type: 'response.created', response: { id: 'follow-up', metadata: previous.response.metadata },
      }));
      connection.receiveProvider(JSON.stringify({
        type: 'response.output_audio.delta', response_id: 'follow-up', item_id: 'assistant-one', content_index: 0, delta: 'AAA=',
      }));
      connection.receiveProvider(JSON.stringify({
        type: 'response.done', response: { id: 'follow-up', status: 'completed', output: [
          { id: 'assistant-one', type: 'message', role: 'assistant', content: [{ type: 'output_audio' }] },
        ] },
      }));
    };
    return { connection, id, runtime, readMessages, clientEvents, pressAddress, finishPrevious };
  }

  it('confirms only the active address review and starts one follow-up with the previous context', async () => {
    const { connection, id, runtime, readMessages, clientEvents, pressAddress, finishPrevious } = await addressReviewCall();
    const record = vi.fn();
    connection.transcript = { expect: vi.fn(), record, response: vi.fn(), completeResponse: vi.fn() };
    await pressAddress(crypto.randomUUID(), 'confirm');
    expect(clientEvents()).not.toContainEqual({ type: 'address_review_closed' });
    await pressAddress(id, 'confirm');
    await pressAddress(id, 'correct');
    expect(clientEvents().filter(event => event.type === 'address_review_closed')).toHaveLength(1);
    expect(readMessages().filter(message => message.type === 'response.create')).toHaveLength(1);
    const [choice] = readMessages().filter(message => message.item?.role === 'user');
    expect(choice.item.content).toEqual([{ type: 'input_text', text: 'Yes, that is the correct property address.' }]);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      speaker: 'user', text: '[Confirmed address on screen]', phase: 'complete',
    }));
    finishPrevious();
    await vi.waitFor(() => expect(connection.confirmedProperty?.eircode).toBe('W91 Y04D'));
    const followUps = readMessages().filter(message => message.type === 'response.create');
    expect(followUps).toHaveLength(2);
    expect(followUps[1].response.input).toEqual(expect.arrayContaining([
      { type: 'item_reference', id: 'user-one' },
      { type: 'item_reference', id: 'assistant-one' },
      { type: 'item_reference', id: choice.item.id },
    ]));
    expect(runtime.turn).not.toHaveBeenCalled();
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it.each(['That’s, yeah, that’s it.', 'That’s it, yeah.'])('accepts a spoken address confirmation with hesitations: %s', async text => {
    const { connection, runtime, readMessages, clientEvents, finishPrevious } = await addressReviewCall();
    finishPrevious();
    const itemId = 'spoken-confirmation';
    for (const type of ['input_audio_buffer.speech_started', 'input_audio_buffer.speech_stopped']) {
      connection.receiveProvider(JSON.stringify({ type, item_id: itemId }));
    }
    connection.receiveProvider(asr(itemId, text));
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: itemId }));
    await connection.scopedCommits;
    await connection.receive({ data: JSON.stringify({ type: 'interrupt' }) });
    await vi.waitFor(() => expect(connection.confirmedProperty?.eircode).toBe('W91 Y04D'));
    expect(clientEvents().filter(event => event.type === 'address_review_closed')).toHaveLength(1);
    expect(readMessages().filter(message => message.type === 'response.create')).toHaveLength(2);
    expect(runtime.turn).not.toHaveBeenCalled();
    await connection.close(false);
  });

  it('recovers a confirmation transcript after the scoped admission deadline once playback has drained', async () => {
    const { connection, runtime, readMessages, finishPrevious } = await addressReviewCall();
    finishPrevious();
    vi.useFakeTimers();
    try {
      connection.playbackUntil = Date.now() + 500;
      const itemId = 'delayed-confirmation';
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: itemId }));
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: itemId }));
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: itemId }));

      await vi.advanceTimersByTimeAsync(900);
      expect(connection.activeTurn?.itemId).toBe(itemId);
      connection.receiveProvider(asr(itemId, 'Yes, that’s it.'));
      await vi.advanceTimersByTimeAsync(0);

      expect(connection.confirmedProperty?.eircode).toBe('W91 Y04D');
      expect(readMessages().filter(message => message.type === 'response.create')).toHaveLength(2);
      expect(runtime.turn).not.toHaveBeenCalled();
      await connection.close(false);
    } finally { vi.useRealTimers(); }
  });

  it('does not admit untranscribed overlapping audio while the address reply is still active', async () => {
    const { connection, readMessages } = await addressReviewCall();
    vi.useFakeTimers();
    try {
      const itemId = 'unconfirmed-overlap';
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: itemId }));
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: itemId }));
      connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: itemId }));

      await vi.advanceTimersByTimeAsync(900);
      await connection.scopedCommits;
      expect(connection.activeTurn?.itemId).toBe('user-one');
      expect(connection.confirmedProperty).toBeUndefined();
      expect(readMessages().filter(message => message.type === 'response.create')).toHaveLength(1);
      await connection.close(false);
    } finally { vi.useRealTimers(); }
  });

  it('asks for a corrected address without reusing the previous Eircode or calling a tool', async () => {
    const { connection, id, readMessages, pressAddress, finishPrevious } = await addressReviewCall();
    expect(connection.lastCheckedProperty?.eircode).toBe('W91 Y04D');
    finishPrevious();
    await pressAddress(id, 'correct');
    expect(connection.lastCheckedProperty?.eircode).toBeUndefined();
    expect(readMessages().at(-1)?.response).toMatchObject({
      tool_choice: 'none', instructions: 'Ask exactly “What’s the correct address or Eircode?”',
    });
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('keeps the card during unrelated speech and ignores a tap while speech is in progress', async () => {
    const { connection, id, clientEvents, readMessages, pressAddress, finishPrevious } = await addressReviewCall();
    finishPrevious();
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'voice-confirmation' }));
    await pressAddress(id, 'confirm');
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: 'voice-confirmation' }));
    connection.receiveProvider(asr('voice-confirmation', 'Could you turn the radio down?'));
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'voice-confirmation' }));
    await connection.scopedCommits;
    expect(clientEvents().filter(event => event.type === 'address_review_closed')).toHaveLength(0);
    expect(readMessages().some(message => message.item?.role === 'user')).toBe(false);
    clearTimeout(connection.playbackReportTimer);
  });
});
