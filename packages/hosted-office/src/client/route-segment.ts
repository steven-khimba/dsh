const entityPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

export function decodeEntityRouteSegment(segment: string): string | undefined {
  let value: string;
  try {
    value = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  return entityPattern.test(value) ? value : undefined;
}

export function encodeEntityRouteSegment(value: string): string {
  if (!entityPattern.test(value)) throw new Error('Invalid entity route identifier.');
  return encodeURIComponent(value);
}

export function isEntityIdentifier(value: string): boolean {
  return entityPattern.test(value);
}
