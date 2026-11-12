interface PropertyWorkSidebarTab {
  readonly id: string;
  readonly kind: string;
}

export interface PropertyWorkBinding {
  readonly sessionId: string;
  readonly propertyId: string;
  readonly instructionId: string | null;
  readonly propertyRevision: number;
  readonly instructionRevision: number | null;
  readonly boundAt: number;
  readonly boundEventSeq: number;
  readonly bindingMode: 'launch' | 'manual';
}

const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

/** Accept only the binding for the mounted private conversation. */
export function propertyWorkBinding(
  value: unknown,
  sessionId: string,
): PropertyWorkBinding | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<PropertyWorkBinding>;
  if (candidate.sessionId !== sessionId || typeof candidate.propertyId !== 'string'
    || !ENTITY_ID.test(candidate.propertyId)
    || candidate.instructionId !== null && (typeof candidate.instructionId !== 'string'
      || !ENTITY_ID.test(candidate.instructionId))
    || !Number.isSafeInteger(candidate.propertyRevision) || (candidate.propertyRevision ?? 0) <= 0
    || candidate.instructionId === null && candidate.instructionRevision !== null
    || candidate.instructionId !== null && (!Number.isSafeInteger(candidate.instructionRevision)
      || (candidate.instructionRevision ?? 0) <= 0)
    || !Number.isFinite(candidate.boundAt) || (candidate.boundAt ?? 0) <= 0
    || !Number.isSafeInteger(candidate.boundEventSeq) || (candidate.boundEventSeq ?? -1) < 0
    || candidate.bindingMode !== 'launch' && candidate.bindingMode !== 'manual') return null;
  return candidate as PropertyWorkBinding;
}

export interface PropertyWorkSidebarController {
  readonly mounted: { getSnapshot(): string | undefined };
  active(): PropertyWorkSidebarTab | undefined;
  close(tabId: string): void;
  isExpanded(): boolean;
  toggleExpanded(): void;
}

/**
 * Remove an unsupported saved Property tab so native layout restoration cannot
 * cover the current conversation with an empty pane on this or later visits.
 */
export function removeUnsupportedPropertyWork(
  sidebar: PropertyWorkSidebarController,
  sessionId: string,
  propertyWorkAvailable: boolean,
): boolean {
  if (propertyWorkAvailable || sidebar.mounted.getSnapshot() !== sessionId) return false;
  const active = sidebar.active();
  if (active?.kind !== 'property-work') return false;
  sidebar.close(active.id);
  if (sidebar.isExpanded()) sidebar.toggleExpanded();
  return true;
}
