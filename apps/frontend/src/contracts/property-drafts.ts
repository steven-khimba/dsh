const instructionPrefix = 'property-details:instruction:';

/** Keep the persisted namespace shared by its editor and resume destinations. */
export function propertyDetailsDraftId(propertyId: string, instructionId?: string): string {
  return instructionId ? `${instructionPrefix}${instructionId}` : `property-details:${propertyId}`;
}

export function propertyDraftInstruction(id: string): string | undefined {
  if (!id.startsWith(instructionPrefix)) return undefined;
  const instructionId = id.slice(instructionPrefix.length);
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(instructionId) ? instructionId : undefined;
}
