import { classifyEircodeConfirmation, classifyPropertyCorrection, LiveVoiceEircodeIntake } from './live-voice-eircode.js';

type IntakePhase = 'collecting' | 'confirming_code' | 'checking' | 'confirming_address' | 'street_address';
export type PropertyDecision = { kind: 'speak'; text: string }
  | { kind: 'lookup'; eircode: string }
  | { kind: 'continue' }
  | { kind: 'ignore' };

export const ASK_PROPERTY_IDENTIFIER = 'What’s the property address or Eircode?';
export const ASK_STREET_ADDRESS = 'What’s the full street address of the property?';
const OFFER_RECOVERY = 'The Eircode is hard to hear. You can press to speak or type it on screen.';

/** One address acquisition at a time. A new property invalidates any earlier evidence. */
export class LiveVoicePropertyIntake {
  readonly id = crypto.randomUUID();
  private readonly recognition = new LiveVoiceEircodeIntake();
  private phase: IntakePhase = 'collecting';
  private pendingCode?: string;
  private repairs = 0;
  private interference: number[] = [];
  offered = false;
  confirmed = false;

  constructor(private readonly supportsFocus: boolean, private readonly offer: (available: boolean) => void) {}

  get awaitsStreetAddress(): boolean { return this.phase === 'street_address'; }

  isRelevant(text: string): boolean {
    return classifyEircodeConfirmation(text) !== 'unknown' || classifyPropertyCorrection(text) !== 'none'
      || this.recognition.isRelevant(text) || /^(?:stop|hang up|end (?:the |this )?call|goodbye)[.! ]*$/iu.test(text.trim());
  }

  tool(itemId: string, modelCandidate: string | undefined, text: string | undefined): PropertyDecision {
    return this.resolve(itemId, modelCandidate, text);
  }

  spoken(itemId: string, text: string, selectedAddress = false): PropertyDecision {
    if (/^(?:stop|hang up|end (?:the |this )?call|goodbye)[.! ]*$/iu.test(text.trim())) return { kind: 'continue' };
    const confirms = selectedAddress ? 'affirmed' : classifyEircodeConfirmation(text);
    if (this.phase === 'confirming_code' && confirms === 'affirmed' && this.pendingCode) return this.lookup(this.pendingCode);
    if (this.phase === 'confirming_address' && confirms === 'affirmed') {
      this.confirmed = true;
      this.closeOffer();
      return { kind: 'continue' };
    }
    const correction = classifyPropertyCorrection(text);
    if (correction === 'different_property' || confirms === 'rejected') {
      this.reset();
      if (!this.recognition.isRelevant(text)) return { kind: 'speak', text: ASK_PROPERTY_IDENTIFIER };
    }
    // Check exact Eircode evidence before interpreting a string as a street address.
    if (this.recognition.isRelevant(text)) return this.resolve(itemId, undefined, text);
    if (correction === 'address_fallback') {
      this.phase = 'street_address';
      this.closeOffer();
      return { kind: 'continue' };
    }
    return { kind: 'ignore' };
  }

  typed(code: string): PropertyDecision {
    if (!this.offered || this.confirmed) return { kind: 'ignore' };
    const outcome = this.recognition.reconcile({ typedCandidate: code });
    if (outcome.kind === 'resolved') return this.lookup(outcome.eircode);
    return { kind: 'speak', text: 'Enter all seven Eircode characters, or give the street address.' };
  }

  interruption(now: number): PropertyDecision {
    if (this.phase !== 'collecting' || this.offered) return { kind: 'ignore' };
    this.interference = this.interference.filter(time => now - time <= 15_000);
    this.interference.push(now);
    return this.interference.length >= 3 ? this.offerRecovery() : { kind: 'ignore' };
  }

  address(): void {
    this.phase = 'confirming_address';
    this.pendingCode = undefined;
    this.closeOffer();
  }

  confirmStreetAddress(address: string): PropertyDecision {
    this.address();
    return { kind: 'speak', text: `I heard ${address}. Is that the correct property address?` };
  }

  fallback(): PropertyDecision {
    if (this.phase === 'street_address') return { kind: 'ignore' };
    this.phase = 'street_address';
    this.pendingCode = undefined;
    this.closeOffer();
    return { kind: 'speak', text: ASK_STREET_ADDRESS };
  }

  closeOffer(): void {
    if (!this.offered) return;
    this.offered = false;
    this.offer(false);
  }

  private resolve(itemId: string, modelCandidate: string | undefined, text: string | undefined): PropertyDecision {
    const outcome = this.recognition.reconcile({ modelCandidate, ...(text ? { transcript: { itemId, text } } : {}) });
    if (outcome.kind === 'resolved') {
      console.info('live_voice_eircode_recovery', { outcome: 'resolved', source: outcome.source });
      if (!outcome.readBack) return this.lookup(outcome.eircode);
      this.pendingCode = outcome.eircode;
      this.phase = 'confirming_code';
      const code = [...outcome.eircode.replace(' ', '')].join(' ');
      return { kind: 'speak', text: `I heard ${code}. Is that the correct Eircode?` };
    }
    if (outcome.kind === 'irrelevant' || this.phase === 'street_address') return { kind: 'ignore' };
    this.phase = 'collecting';
    this.repairs += 1;
    console.info('live_voice_eircode_recovery', { outcome: outcome.kind, attempt: this.repairs });
    if (this.repairs >= 2) return this.offered ? { kind: 'ignore' } : this.offerRecovery();
    return { kind: 'speak', text: outcome.prompt };
  }

  private offerRecovery(): PropertyDecision {
    if (!this.supportsFocus) return this.fallback();
    this.offered = true;
    this.offer(true);
    return { kind: 'speak', text: OFFER_RECOVERY };
  }

  private lookup(eircode: string): PropertyDecision {
    this.phase = 'checking';
    this.pendingCode = undefined;
    return { kind: 'lookup', eircode };
  }

  private reset(): void {
    this.recognition.reset();
    this.phase = 'collecting';
    this.pendingCode = undefined;
    this.repairs = 0;
    this.interference = [];
    this.closeOffer();
  }
}
