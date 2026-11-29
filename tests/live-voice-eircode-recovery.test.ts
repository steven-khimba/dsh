import { describe, expect, it } from 'vitest';
import {
  classifyEircodeConfirmation,
  classifyPropertyCorrection,
  LiveVoiceEircodeIntake,
  spokenEircodeRuns,
} from '../apps/gateway/src/live-voice-eircode.js';
import { prepareVoiceWorkspaceRequest, voiceWorkspaceEircodeCandidate } from '../apps/gateway/src/live-voice-workspace-request.js';

describe('live voice Eircode evidence', () => {
  it.each([
    ['W nine one Y zero four D.', ['W91Y04D']],
    ['D six double you X nine V X', ['D6WX9VX']],
    ['D for Delta', ['D']],
  ])('extracts bounded characters from %s', (speech, expected) => {
    expect(spokenEircodeRuns(speech)).toEqual(expected);
  });

  it('uses a complete same-item transcript when the model loses the routing key', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.reconcile({
      modelCandidate: 'Y04D',
      transcript: { itemId: 'item-1', text: 'W nine one Y zero four D.' },
    })).toEqual({ kind: 'resolved', eircode: 'W91 Y04D', source: 'transcript', readBack: false });
  });

  it('does not truncate an overlong model candidate and trusts one unambiguous full transcript', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.reconcile({
      modelCandidate: 'W910Y04D',
      transcript: { itemId: 'item-overlong', text: 'W nine one Y zero four D' },
    })).toEqual({ kind: 'resolved', eircode: 'W91 Y04D', source: 'transcript', readBack: false });
    const modelOnly = new LiveVoiceEircodeIntake();
    expect(modelOnly.reconcile({ modelCandidate: 'W910Y04D' })).toEqual({
      kind: 'repair', prompt: 'Could you give me the first three Eircode characters, one at a time?',
    });
  });

  it('preserves verified partial evidence when a later model candidate is malformed', () => {
    const intake = new LiveVoiceEircodeIntake();
    intake.reconcile({ transcript: { itemId: 'verified-partial', text: 'W nine one Y zero four' } });
    expect(intake.reconcile({ modelCandidate: 'W910Y04D' })).toEqual({
      kind: 'repair', routingKey: 'W91', prompt: 'Could you repeat the last character, one character at a time?',
    });
  });

  it('joins labelled speech fragments separated by ordinary transcription glue', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.reconcile({
      transcript: { itemId: 'item-glue', text: 'The Eircode is W nine one, then Y zero four D.' },
    })).toEqual({ kind: 'resolved', eircode: 'W91 Y04D', source: 'transcript', readBack: false });
  });

  it('requires a read-back for an uncorroborated model candidate', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.reconcile({ modelCandidate: 'W91 Y04D' })).toEqual({
      kind: 'resolved', eircode: 'W91 Y04D', source: 'model', readBack: true,
    });
  });

  it('recognises agreement between the model and completed transcript', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.reconcile({
      modelCandidate: 'W91 Y04D', transcript: { itemId: 'item-2', text: 'W 9 1 Y 0 4 D' },
    })).toEqual({ kind: 'resolved', eircode: 'W91 Y04D', source: 'agreement', readBack: false });
  });

  it('preserves the routing key and split suffix across committed turns', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.reconcile({ transcript: { itemId: 'prefix', text: 'W nine one' } })).toMatchObject({
      kind: 'repair', routingKey: 'W91',
    });
    expect(intake.reconcile({ transcript: { itemId: 'suffix', text: 'Y, zero, four' } })).toMatchObject({
      kind: 'repair', routingKey: 'W91', prompt: expect.stringContaining('last character'),
    });
    expect(intake.reconcile({ transcript: { itemId: 'last', text: 'D for Delta' } })).toEqual({
      kind: 'resolved', eircode: 'W91 Y04D', source: 'transcript', readBack: false,
    });
  });

  it('preserves the exceptional D6W routing key', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.reconcile({ transcript: { itemId: 'item-3', text: 'D six double you X nine V X' } })).toEqual({
      kind: 'resolved', eircode: 'D6W X9VX', source: 'transcript', readBack: false,
    });
  });

  it('surfaces only disputed positions and does not overwrite them', () => {
    const intake = new LiveVoiceEircodeIntake();
    intake.reconcile({ modelCandidate: 'W91 Y04D' });
    expect(intake.reconcile({ transcript: { itemId: 'item-4', text: 'W 9 1 Y 0 4 V' } })).toEqual({
      kind: 'conflict', positions: [7], prompt: 'Could you repeat the last character, one character at a time?',
    });
    expect(intake.reconcile({ transcript: { itemId: 'item-4-repair', text: 'D for Delta' } })).toEqual({
      kind: 'resolved', eircode: 'W91 Y04D', source: 'agreement', readBack: false,
    });
  });

  it('allows exact typed evidence to replace unresolved speech', () => {
    const intake = new LiveVoiceEircodeIntake();
    intake.reconcile({ transcript: { itemId: 'item-5', text: 'W nine one Y zero four' } });
    expect(intake.reconcile({ typedCandidate: 'D6W X9VX' })).toEqual({
      kind: 'resolved', eircode: 'D6W X9VX', source: 'typed', readBack: false,
    });
  });

  it('keeps unrelated utterances out of a new intake and accepts a one-character repair only after scope exists', () => {
    const intake = new LiveVoiceEircodeIntake();
    expect(intake.isRelevant('Do the valuation for the vendor')).toBe(false);
    expect(intake.isRelevant('D for Delta')).toBe(false);
    intake.reconcile({ transcript: { itemId: 'item-6', text: 'W nine one Y zero four' } });
    expect(intake.isRelevant('D for Delta')).toBe(true);
    expect(intake.isRelevant('I have a question about a valuation')).toBe(false);
    expect(intake.isRelevant('Why are you asking?')).toBe(false);
    expect(intake.isRelevant('A property near a hotel')).toBe(false);
    expect(intake.isRelevant('a')).toBe(false);
    intake.reset();
    expect(intake.reconcile({ transcript: { itemId: 'item-7', text: 'D for Delta' } })).toEqual({ kind: 'irrelevant' });
  });
});

describe('live voice Eircode scope classifiers', () => {
  it.each(['yes', "that's right", 'exactly', 'the right property', 'That’s, yeah, that’s it.', 'That’s it, yeah.'])(
    'accepts confirmation %s', text => {
      expect(classifyEircodeConfirmation(text)).toBe('affirmed');
    },
  );

  it.each(['no', "yes, but that isn't right", 'that is the wrong property'])('gives rejection precedence for %s', text => {
    expect(classifyEircodeConfirmation(text)).toBe('rejected');
  });

  it.each(['I think it might be', 'right beside the school', 'Tak, słucham.', 'Yeah, hold on', 'That’s a good area, yeah'])(
    'does not infer confirmation from %s', text => {
      expect(classifyEircodeConfirmation(text)).toBe('unknown');
    },
  );

  it('separates a property reset from an address fallback', () => {
    expect(classifyPropertyCorrection('No, that is the wrong property')).toBe('different_property');
    expect(classifyPropertyCorrection('The address is 14 Main Street')).toBe('address_fallback');
    expect(classifyPropertyCorrection('14 Main Street')).toBe('address_fallback');
    expect(classifyPropertyCorrection('It is near the village')).toBe('none');
  });
});

describe('workspace Eircode collection input', () => {
  it('exposes the existing explicit and labelled candidates', () => {
    expect(voiceWorkspaceEircodeCandidate({ eircode: 'W91 Y04D' })).toEqual({ candidate: 'W91 Y04D', collectEircode: false });
    expect(voiceWorkspaceEircodeCandidate({ request: 'Check Eircode: W91 Y04D' })).toEqual({
      request: 'Check Eircode: W91 Y04D', candidate: 'W91 Y04D', collectEircode: false,
    });
  });

  it('admits a collection-only tool call while preserving the existing fallback', () => {
    expect(voiceWorkspaceEircodeCandidate({ collectEircode: true })).toEqual({ collectEircode: true });
    expect(prepareVoiceWorkspaceRequest({ collectEircode: true }, undefined)).toEqual({
      result: { eircodeCorrection: 'Could you give me the Eircode one character at a time, starting with the first three?' },
    });
  });
});
