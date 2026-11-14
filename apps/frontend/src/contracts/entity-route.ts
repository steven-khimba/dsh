const entityIdentifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

/** Decode one URL segment and then enforce the CRM identifier contract. */
export function decodeEntityRouteSegment(segment: string): string | undefined {
  let value: string;
  try {
    value = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  return entityIdentifier.test(value) ? value : undefined;
}

/** Emit the single canonical URL representation of a CRM identifier. */
export function encodeEntityRouteSegment(value: string): string {
  if (!entityIdentifier.test(value)) throw new Error('Invalid entity route identifier.');
  return encodeURIComponent(value);
}
