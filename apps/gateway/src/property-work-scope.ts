import { gatewayIdentifierPattern } from './security.js';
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

const identifier = gatewayIdentifierPattern(128);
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
  if (targets.some(item => item === undefined) || !targets.length) return { kind: 'deny', message: 'This CRM operation is not safely linked to the open property work.' };
  const unique = new Map<string, { kind: PropertyWorkTargetKind; id: string }>();
  for (const item of targets as Array<{ kind: PropertyWorkTargetKind; id: string }>) unique.set(`${item.kind}\0${item.id}`, item);
  return { kind: 'authorise', input: { propertyId: binding.propertyId, ...(binding.instructionId ? { instructionId: binding.instructionId } : {}), targets: [...unique.values()] } };
}

function exactContext(input: Record<string, unknown>, binding: PropertyWorkBinding): boolean {
  return input.propertyId === binding.propertyId && (input.instructionId ?? null) === binding.instructionId;
}

function createTargets(input: Record<string, unknown>): Array<{ kind: PropertyWorkTargetKind; id: string } | undefined> {
  const kind = input.kind, data = object(input.data);
  if (!data || typeof kind !== 'string') return [undefined];
  if (kind === 'task' || kind === 'activity') return [target(data.linkedRecordKind, data.linkedRecordId)];
  if (kind === 'enquiry') {
    const links = [];
    if (data.propertyId !== null && data.propertyId !== undefined) links.push(target('property', data.propertyId));
    if (data.instructionId !== null && data.instructionId !== undefined) links.push(target('instruction', data.instructionId));
    return links.length ? links : [undefined];
  }
  if (kind === 'viewing') return [target('property', data.propertyId), target('instruction', data.instructionId)];
  if (kind === 'offer' || kind === 'sale_transaction' || kind === 'letting_transaction') return [target('instruction', data.instructionId)];
  return [undefined];
}

function updateTargets(input: Record<string, unknown>): Array<{ kind: PropertyWorkTargetKind; id: string } | undefined> {
  const current = target(input.kind, input.id), data = object(input.data);
  if (!data) return [undefined];
  if (input.kind === 'property') return data.parentPropertyId === null || data.parentPropertyId === undefined
    ? [current] : [current, target('property', data.parentPropertyId)];
  if (input.kind === 'instruction') return [current, target('property', data.propertyId)];
  return [current, ...createTargets(input)];
}

/** Shared by the gateway and CRM so supplied targets cannot omit a mutation's new ownership links. */
export function scopeCrmRuntimeOperation(operation: string, rawInput: unknown, binding: PropertyWorkBinding | null): CrmRuntimeScopeDecision {
  if (!binding) return { kind: 'unbound' };
  const input = object(rawInput);
  if (!input) return { kind: 'deny', message: 'The CRM operation input is invalid.' };
  if (operation === 'property.work.get' || operation === 'property.work.list') return exactContext(input, binding) ? { kind: 'direct' } : { kind: 'deny', message: 'The CRM request does not match the open property and instruction.' };
  if (operation === 'record.get' || operation === 'record.archive') return authorisation(binding, [target(input.kind, input.id)]);
  if (operation === 'record.update') return authorisation(binding, updateTargets(input));
  if (operation === 'record.create') return authorisation(binding, createTargets(input));
  const operationTarget: Record<string, PropertyWorkTargetKind> = {
    'task.transition': 'task', 'instruction.transition': 'instruction', 'offer.amend': 'offer', 'offer.acknowledge': 'offer',
    'offer.notify_client': 'offer', 'offer.transition': 'offer', 'sale.progress': 'sale_transaction',
    'sale.fall_through': 'sale_transaction', 'letting.progress': 'letting_transaction',
  };
  if (operationTarget[operation]) return authorisation(binding, [target(operationTarget[operation], input.id)]);
  if (operation === 'activity.note.propose') return authorisation(binding, [target(input.targetKind, input.targetId)]);
  if (operation === 'instruction.overlaps') return authorisation(binding, [target('property', input.propertyId)]);
  if (operation === 'email.draft.propose' || operation === 'email.draft.list') return authorisation(binding, [target('enquiry', input.enquiryId)]);
  if (operation === 'document.search') {
    if (input.ownerKind !== 'property' && input.ownerKind !== 'instruction') return { kind: 'deny', message: 'Property conversations can search documents only for their property or instruction.' };
    return authorisation(binding, [target(input.ownerKind, input.ownerId)]);
  }
  if (operation === 'calendar.propose' || operation === 'calendar.status') return authorisation(binding, [target('viewing', input.appointmentId)]);
  return { kind: 'deny', message: 'Open a general private chat to use this agency-wide CRM operation.' };
}
