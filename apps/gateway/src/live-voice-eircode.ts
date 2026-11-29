import { heardEircodeRoutingKey, normaliseEircodeInput } from './eircode-format.js';

type EvidenceSource = 'model' | 'transcript';
type Slot = { character: string; sources: Set<EvidenceSource> };

export type EircodeResolution =
  | { kind: 'resolved'; eircode: string; source: 'agreement' | 'transcript' | 'model' | 'typed'; readBack: boolean }
  | { kind: 'repair'; prompt: string; routingKey?: string }
  | { kind: 'conflict'; prompt: string; positions: number[] }
  | { kind: 'irrelevant' };

export type EircodeReconciliationInput = {
  modelCandidate?: string;
  transcript?: { itemId: string; text: string };
  typedCandidate?: string;
};

const digitWords = new Map<string, string>([
  ['zero', '0'], ['oh', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'],
  ['five', '5'], ['six', '6'], ['seven', '7'], ['eight', '8'], ['nine', '9'],
]);
const phonetics = new Map<string, string>([
  ['alpha', 'A'], ['bravo', 'B'], ['charlie', 'C'], ['delta', 'D'], ['echo', 'E'], ['foxtrot', 'F'],
  ['golf', 'G'], ['hotel', 'H'], ['india', 'I'], ['juliett', 'J'], ['juliet', 'J'], ['kilo', 'K'],
  ['lima', 'L'], ['mike', 'M'], ['november', 'N'], ['oscar', 'O'], ['papa', 'P'], ['quebec', 'Q'],
  ['romeo', 'R'], ['sierra', 'S'], ['tango', 'T'], ['uniform', 'U'], ['victor', 'V'],
  ['whiskey', 'W'], ['whisky', 'W'], ['xray', 'X'], ['yankee', 'Y'], ['zulu', 'Z'],
]);
const letterNames = new Map<string, string>([
  ['ay', 'A'], ['bee', 'B'], ['cee', 'C'], ['dee', 'D'], ['ee', 'E'], ['ef', 'F'], ['gee', 'G'],
  ['aitch', 'H'], ['eye', 'I'], ['jay', 'J'], ['kay', 'K'], ['el', 'L'], ['em', 'M'], ['en', 'N'],
  ['pee', 'P'], ['cue', 'Q'], ['ess', 'S'], ['tee', 'T'], ['vee', 'V'],
  ['zed', 'Z'], ['zee', 'Z'],
]);
const allowedSuffix = /^[0-9AC-FHKNPRTV-Y]$/u;
const eircodeLabel = /\b(?:eir[ \t-]*code|air[ \t-]*code|postcode)\b/iu;

function words(value: string): string[] {
  return value.toLowerCase().replace(/double[ \t]+(?:u|you)/gu, ' w ').match(/[a-z]+(?:'[a-z]+)?|[0-9]+/gu) ?? [];
}

function wordCharacter(token: string): string | undefined {
  if (/^[a-z]$/u.test(token)) return token.toUpperCase();
  if (/^[0-9]+$/u.test(token)) return token;
  return digitWords.get(token) ?? phonetics.get(token) ?? letterNames.get(token);
}

/** Return bounded character runs. Ordinary words break a run instead of being guessed as letters. */
export function spokenEircodeRuns(value: string): string[] {
  const tokens = words(value);
  const runs: string[] = [];
  let current = '';
  const finish = () => {
    if (current) runs.push(current);
    current = '';
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const character = wordCharacter(token);
    const phonetic = tokens[index + 1] === 'for' ? phonetics.get(tokens[index + 2] ?? '') : undefined;
    if (character?.length === 1 && phonetic === character) {
      current += character;
      index += 2;
      continue;
    }
    if (character !== undefined) {
      current += character;
      continue;
    }
    finish();
  }
  finish();
  return runs.filter(run => run.length <= 16);
}

function normaliseCharacter(character: string): string {
  return character === 'O' ? '0' : character;
}

function validAt(character: string, position: number): boolean {
  if (position >= 3) return allowedSuffix.test(character);
  if (position === 0) return /^[AC-FHKNPRTV-Y]$/u.test(character);
  if (position === 1) return /^[0-9]$/u.test(character);
  return /^[0-9W]$/u.test(character);
}

function positionName(position: number): string {
  return position === 6 ? 'the last character' : `character ${position + 1}`;
}

function positionsPrompt(positions: number[]): string {
  if (positions.length === 1) return `Could you repeat ${positionName(positions[0]!)}, one character at a time?`;
  return `Could you repeat characters ${positions.map(position => position + 1).join(' and ')}, one at a time?`;
}

function formatted(compact: string): string {
  return `${compact.slice(0, 3)} ${compact.slice(3)}`;
}

function explicitSingleCharacter(value: string): boolean {
  const text = value.trim().replace(/[.,!?]+$/gu, '').trim();
  if (/^[A-Z0-9]$/u.test(text)) return true;
  const token = text.toLowerCase();
  if (digitWords.has(token) || phonetics.has(token) || letterNames.has(token)) return true;
  const parts = words(text);
  return parts.length === 3 && /^[a-z]$/u.test(parts[0]!) && parts[1] === 'for'
    && phonetics.get(parts[2]!) === parts[0]!.toUpperCase();
}

/**
 * Call-scoped Eircode evidence. The caller controls when a property intake starts
 * and resets, so unrelated transcript text is never promoted into lookup input.
 */
export class LiveVoiceEircodeIntake {
  private slots: Array<Slot | undefined> = Array.from({ length: 7 });

  reset(): void {
    this.slots = Array.from({ length: 7 });
  }

  isRelevant(text: string): boolean {
    const runs = spokenEircodeRuns(text);
    const scopedSequence = this.slots.some(Boolean) && runs.some(run => run.length >= 2) && words(text).every(token =>
      wordCharacter(token) !== undefined || ['for', 'is', "it's", 'it', 'the', 'code', 'eircode', 'and', 'then'].includes(token));
    return eircodeLabel.test(text) || runs.some(run => run.length >= 3)
      || scopedSequence || (this.slots.some(Boolean) && explicitSingleCharacter(text));
  }

  reconcile(input: EircodeReconciliationInput): EircodeResolution {
    if (input.typedCandidate !== undefined) {
      const compact = normaliseEircodeInput(input.typedCandidate);
      if (!compact) return { kind: 'repair', prompt: 'Enter all seven Eircode characters.' };
      this.slots = [...compact].map(character => ({ character, sources: new Set<EvidenceSource>() }));
      return { kind: 'resolved', eircode: formatted(compact), source: 'typed', readBack: false };
    }

    const evidence = ([
      ...(input.modelCandidate === undefined ? [] : this.placements(input.modelCandidate, 'model')),
      ...(input.transcript === undefined ? [] : this.placements(input.transcript.text, 'transcript')),
    ]).filter(candidate => candidate.placements.size > 0);
    if (!evidence.length) return this.repairOrIrrelevant(input);

    const proposed = new Map<number, Map<string, Set<EvidenceSource>>>();
    for (const candidate of evidence) {
      for (const [position, character] of candidate.placements) {
        const variants = proposed.get(position) ?? new Map<string, Set<EvidenceSource>>();
        const sources = variants.get(character) ?? new Set<EvidenceSource>();
        sources.add(candidate.source);
        variants.set(character, sources);
        proposed.set(position, variants);
      }
    }
    const conflicts = [...proposed].filter(([position, variants]) => variants.size > 1
      || (this.slots[position] !== undefined && !variants.has(this.slots[position]!.character))).map(([position]) => position);
    if (conflicts.length) {
      for (const [position, variants] of proposed) {
        if (conflicts.includes(position) || variants.size !== 1) continue;
        const [character, sources] = [...variants][0]!;
        const slot = this.slots[position];
        if (slot?.character === character) for (const source of sources) slot.sources.add(source);
        else if (!slot) this.slots[position] = { character, sources };
      }
      for (const position of conflicts) this.slots[position] = undefined;
      return { kind: 'conflict', positions: conflicts.map(position => position + 1), prompt: positionsPrompt(conflicts) };
    }
    for (const [position, variants] of proposed) {
      const [character, sources] = [...variants][0]!;
      const slot = this.slots[position];
      if (slot) for (const source of sources) slot.sources.add(source);
      else this.slots[position] = { character, sources };
    }
    return this.resultFromState();
  }

  private placements(value: string, source: EvidenceSource): Array<{ source: EvidenceSource; placements: Map<number, string> }> {
    const direct = normaliseEircodeInput(value);
    const spoken = spokenEircodeRuns(value);
    const joined = spoken.join('');
    const candidates = direct ? [direct]
      : joined.length >= 5 && joined.length <= 7 && heardEircodeRoutingKey(joined.slice(0, 3)) ? [joined]
        : spoken.sort((left, right) => right.length - left.length);
    const runs = source === 'model' ? candidates.filter(run => run.length <= 7) : candidates;
    return runs.slice(0, 3).map(run => ({ source, placements: this.place(run) })).filter(candidate => candidate.placements.size > 0);
  }

  private place(value: string): Map<number, string> {
    const characters = [...value.toUpperCase()].map(normaliseCharacter);
    let positions: number[];
    const firstThree = characters.slice(0, 3).join('');
    const hasRouting = heardEircodeRoutingKey(firstThree) === firstThree;
    const currentRouting = this.slots.slice(0, 3).map(slot => slot?.character ?? '').join('');
    if (characters.length > 7 && hasRouting) positions = [0, 1, 2];
    else if (characters.length >= 5 && hasRouting) positions = characters.map((_, index) => index);
    else if (characters.length <= 4 && heardEircodeRoutingKey(currentRouting)) {
      const missingSuffix = [3, 4, 5, 6].filter(position => this.slots[position] === undefined);
      positions = characters.length === 3 && firstThree === currentRouting ? [0, 1, 2]
        : characters.length === 4 ? [3, 4, 5, 6] : missingSuffix.slice(0, characters.length);
    } else if (characters.length === 3 && hasRouting) {
      positions = [0, 1, 2];
    } else if (!this.slots.some(Boolean)) {
      positions = [];
    } else {
      const missing = this.slots.map((slot, position) => slot ? -1 : position).filter(position => position >= 0);
      positions = missing.slice(0, characters.length);
    }
    const placements = new Map<number, string>();
    positions.forEach((position, index) => {
      const character = characters[index];
      if (character !== undefined && validAt(character, position)) placements.set(position, character);
    });
    return placements;
  }

  private resultFromState(): EircodeResolution {
    const compact = this.slots.map(slot => slot?.character ?? '').join('');
    const complete = normaliseEircodeInput(compact);
    if (complete) {
      const hasModel = this.slots.some(slot => slot?.sources.has('model'));
      const hasTranscript = this.slots.some(slot => slot?.sources.has('transcript'));
      const hasModelOnly = this.slots.some(slot => slot?.sources.has('model') && !slot.sources.has('transcript'));
      const source = hasModelOnly ? 'model' : hasModel && hasTranscript ? 'agreement' : hasTranscript ? 'transcript' : 'model';
      return { kind: 'resolved', eircode: formatted(complete), source, readBack: hasModelOnly };
    }
    const routingKey = heardEircodeRoutingKey(compact.slice(0, 3));
    if (!routingKey) return { kind: 'repair', prompt: 'Could you give me the first three Eircode characters, one at a time?' };
    const missing = this.slots.map((slot, position) => slot ? -1 : position).filter(position => position >= 0);
    const prompt = missing.length === 4
      ? `I heard ${[...routingKey].join(' ')}. Could you repeat the last four characters, one at a time?`
      : positionsPrompt(missing);
    return { kind: 'repair', prompt, routingKey };
  }

  private repairOrIrrelevant(input: EircodeReconciliationInput): EircodeResolution {
    if (!this.slots.some(Boolean) && input.modelCandidate === undefined && !eircodeLabel.test(input.modelCandidate ?? '')
      && !eircodeLabel.test(input.transcript?.text ?? '')) return { kind: 'irrelevant' };
    return this.resultFromState();
  }
}

/** Exact, short confirmation only. A negative expression always wins. */
export function classifyEircodeConfirmation(text: string): 'affirmed' | 'rejected' | 'unknown' {
  const value = text.trim().toLowerCase().replaceAll('’', "'").replace(/[,!.?]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!value || value.split(/\s+/u).length > 12) return 'unknown';
  if (/\b(?:no|nope|incorrect|wrong|different|isn'?t|is not|not right|not correct|don'?t)\b/u.test(value)) return 'rejected';
  const confirmation = value.replace(/^that(?:'s| is) (?=(?:yes|yeah|yep) )/u, '').replace(/ (?:yes|yeah|yep)$/u, '');
  return /^(?:(?:yes|yeah|yep)(?: |$))?(?:correct|exactly|right|that(?:'s| is) (?:right|it|correct|the right (?:property|address))|it is|the right property)?$/u.test(confirmation)
    ? 'affirmed' : 'unknown';
}

/** Keep an explicit property reset separate from a caller supplying an address fallback. */
export function classifyPropertyCorrection(text: string): 'different_property' | 'address_fallback' | 'none' {
  const value = text.trim().toLowerCase();
  if (/\b(?:wrong|different|another|new) (?:property|address)\b|\bnot (?:the|that|my) property\b|\bthat(?:'s| is) not it\b/u.test(value)) {
    return 'different_property';
  }
  if (/\b(?:the )?address is\b|\b(?:it(?:'s| is)|the property is) at\b/u.test(value)
    || /\b\d{1,5}\s+[\p{L}'-]+(?:\s+[\p{L}'-]+){0,4}\s+(?:street|st|road|rd|avenue|ave|drive|dr|lane|ln|court|ct|park|place|pl|terrace|close|way)\b/iu.test(value)) {
    return 'address_fallback';
  }
  return 'none';
}
