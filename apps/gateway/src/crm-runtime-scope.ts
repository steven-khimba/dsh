export type PropertyWorkTargetKind = 'property' | 'instruction' | 'task' | 'activity' | 'enquiry' | 'viewing'
  | 'offer' | 'sale_transaction' | 'letting_transaction' | 'document';

export interface PropertyWorkBinding {
  propertyId: string;
  instructionId: string | null;
}

export interface PropertyWorkAuthorisation {
  propertyId: string;
  instructionId?: string;
  targets: Array<{ kind: PropertyWorkTargetKind; id: string }>;
}

export type CrmRuntimeScopeDecision =
  | { kind: 'unbound' }
  | { kind: 'direct' }
  | { kind: 'authorise'; input: PropertyWorkAuthorisation }
  | { kind: 'deny'; message: string };

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const targetKinds = new Set<PropertyWorkTargetKind>([
  'property', 'instruction', 'task', 'activity', 'enquiry', 'viewing', 'offer', 'sale_transaction', 'letting_transaction', 'document',
]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function id(value: unknown): string | undefined {
  return typeof value === 'string' && identifier.test(value) ? value : undefined;
}

function target(kind: unknown, value: unknown): { kind: PropertyWorkTargetKind; id: string } | undefined {
  const targetId = id(value);
  return typeof kind === 'string' && targetKinds.has(kind as PropertyWorkTargetKind) && targetId
    ? { kind: kind as PropertyWorkTargetKind, id: targetId } : undefined;
}

function authorisation(binding: PropertyWorkBinding, targets: Array<{ kind: PropertyWorkTargetKind; id: string } | undefined>): CrmRuntimeScopeDecision {
  if (targets.some(item => item === undefined) || !targets.length) {
    return { kind: 'deny', message: 'This CRM operation is not safely linked to the open property work.' };
  }
  const unique = new Map<string, { kind: PropertyWorkTargetKind; id: string }>();
  for (const item of targets as Array<{ kind: PropertyWorkTargetKind; id: string }>) unique.set(`${item.kind}\0${item.id}`, item);
  return {
    kind: 'authorise',
    input: {
      propertyId: binding.propertyId,
      ...(binding.instructionId ? { instructionId: binding.instructionId } : {}),
      targets: [...unique.values()],
    },
  };
}

function exactContext(input: Record<string, unknown>, binding: PropertyWorkBinding): boolean {
  if (input.propertyId !== binding.propertyId) return false;
  const suppliedInstruction = input.instructionId ?? null;
  return suppliedInstruction === binding.instructionId;
}

function createTargets(input: Record<string, unknown>): Array<{ kind: PropertyWorkTargetKind; id: string } | undefined> {
  const kind = input.kind;
  const data = object(input.data);
  if (!data || typeof kind !== 'string') return [undefined];
  if (kind === 'task' || kind === 'activity') return [target(data.linkedRecordKind, data.linkedRecordId)];
  if (kind === 'enquiry') {
    const targets = [data.propertyId ? target('property', data.propertyId) : undefined, data.instructionId ? target('instruction', data.instructionId) : undefined]
      .filter((item, _index, all) => item !== undefined || all.every(candidate => candidate === undefined));
    return targets;
  }
  if (kind === 'viewing') return [target('property', data.propertyId), target('instruction', data.instructionId)];
  if (kind === 'offer' || kind === 'sale_transaction' || kind === 'letting_transaction') return [target('instruction', data.instructionId)];
  return [undefined];
}

function updateTargets(input: Record<string, unknown>): Array<{ kind: PropertyWorkTargetKind; id: string } | undefined> {
  const current = target(input.kind, input.id);
  const data = object(input.data);
  if (!data || typeof input.kind !== 'string') return [undefined];
  if (input.kind === 'property') {
    return data.parentPropertyId ? [current, target('property', data.parentPropertyId)] : [current];
  }
  if (input.kind === 'instruction') return [current, target('property', data.propertyId)];
  return [current, ...createTargets(input)];
}

/**
 * Turn a private-chat CRM call into a canonical CRM-owned scope check.
 * Unbound chats retain the existing agency-wide tool surface. Bound chats are
 * deliberately limited to property work; unknown operations fail closed.
 */
export function scopeCrmRuntimeOperation(
  operation: string,
  rawInput: unknown,
  binding: PropertyWorkBinding | null,
): CrmRuntimeScopeDecision {
  if (!binding) return { kind: 'unbound' };
  const input = object(rawInput);
  if (!input) return { kind: 'deny', message: 'The CRM operation input is invalid.' };

  if (operation === 'property.work.get' || operation === 'property.work.list') {
    return exactContext(input, binding)
      ? { kind: 'direct' }
      : { kind: 'deny', message: 'The CRM request does not match the open property and instruction.' };
  }

  if (operation === 'record.get' || operation === 'record.archive') {
    return authorisation(binding, [target(input.kind, input.id)]);
  }
  if (operation === 'record.update') return authorisation(binding, updateTargets(input));
  if (operation === 'record.create') return authorisation(binding, createTargets(input));

  const operationTarget: Record<string, PropertyWorkTargetKind> = {
    'task.transition': 'task',
    'instruction.transition': 'instruction',
    'offer.amend': 'offer',
    'offer.acknowledge': 'offer',
    'offer.notify_client': 'offer',
    'offer.transition': 'offer',
    'sale.progress': 'sale_transaction',
    'sale.fall_through': 'sale_transaction',
    'letting.progress': 'letting_transaction',
  };
  if (operationTarget[operation]) return authorisation(binding, [target(operationTarget[operation], input.id)]);

  if (operation === 'activity.note.propose') return authorisation(binding, [target(input.targetKind, input.targetId)]);
  if (operation === 'instruction.overlaps') return authorisation(binding, [target('property', input.propertyId)]);
  if (operation === 'email.draft.propose' || operation === 'email.draft.list') {
    return authorisation(binding, [target('enquiry', input.enquiryId)]);
  }
  if (operation === 'document.search') {
    if (input.ownerKind !== 'property' && input.ownerKind !== 'instruction') {
      return { kind: 'deny', message: 'Property conversations can search documents only for their property or instruction.' };
    }
    return authorisation(binding, [target(input.ownerKind, input.ownerId)]);
  }
  if (operation === 'calendar.propose' || operation === 'calendar.status') {
    return authorisation(binding, [target('viewing', input.appointmentId)]);
  }

  return { kind: 'deny', message: 'Open a general private chat to use this agency-wide CRM operation.' };
}
