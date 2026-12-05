import { decodeEntityRouteSegment, encodeEntityRouteSegment } from './entity-route.js';

export type PropertyRegister = 'prospects' | 'valuations' | 'tenancies';
interface RegisterLocation {
  readonly register: PropertyRegister;
  readonly hash: string;
  readonly create: boolean;
  readonly organisationId?: string;
  readonly recordId?: string;
  readonly prefill?: string;
}

export function registerRecordHash(register: PropertyRegister, organisationId: string, recordId: string): string {
  return `#properties/${register}/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(recordId)}`;
}

export function propertyRegisterLocation(hash: string): RegisterLocation | undefined {
  const prefill = /^#properties\/prospects\/new\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu.exec(hash)?.[1];
  if (prefill) return { register: 'prospects', hash, create: true, prefill };
  const match = /^#properties\/(prospects|valuations|tenancies)(?:\/(new|[^/]+\/[^/]+))?$/u.exec(hash);
  if (!match) return undefined;
  const register: PropertyRegister = match[1] === 'tenancies' ? 'tenancies' : match[1] === 'prospects' ? 'prospects' : 'valuations';
  if (register === 'tenancies' && match[2] === 'new') return undefined;
  if (!match[2] || match[2] === 'new') return { register, hash, create: match[2] === 'new' };
  const [organisation, record] = match[2].split('/');
  if (register === 'prospects' && organisation === 'new') return undefined;
  const organisationId = decodeEntityRouteSegment(organisation ?? '');
  const recordId = decodeEntityRouteSegment(record ?? '');
  return organisationId && recordId ? { register, organisationId, recordId, hash: registerRecordHash(register, organisationId, recordId), create: false } : undefined;
}
