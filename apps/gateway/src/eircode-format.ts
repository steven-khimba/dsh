const routingKey = /^(?:[AC-FHKNPRTV-Y][0-9]{2}|D6W)$/u;
const compactEircode = /^(?:[AC-FHKNPRTV-Y][0-9]{2}|D6W)[0-9AC-FHKNPRTV-Y]{4}$/u;
const separatedEircodeCandidate = /^[A-Z0-9](?:[\s\p{Pd}]*[A-Z0-9]){6}$/u;

/**
 * Normalise a complete Eircode candidate for exact lookup.
 *
 * Eircode does not use the letter O, so speech recognition's O/zero ambiguity
 * can be resolved without changing any valid Eircode letter.
 */
export function normaliseEircodeInput(value: string): string | undefined {
  const input = value.trim().toUpperCase();
  if (!separatedEircodeCandidate.test(input)) return undefined;
  const candidate = input
    .replace(/[\s\p{Pd}]/gu, '')
    .replaceAll('O', '0');
  return compactEircode.test(candidate) ? candidate : undefined;
}

export function heardEircodeRoutingKey(value: string): string | undefined {
  const prefix = value.trim().toUpperCase().replace(/[\s\p{Pd}]/gu, '').replaceAll('O', '0').slice(0, 3);
  return routingKey.test(prefix) ? prefix : undefined;
}
