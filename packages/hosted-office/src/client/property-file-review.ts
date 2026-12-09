export interface PrivatePropertyFile {
  artifactId: string;
  filename: string;
  contentType: string;
  bytes: number;
  digest: string;
  artifactVersion: number;
  createdAt: number;
}

export interface PropertyResultReference {
  referenceId: string;
  filename: string;
  contentType: string;
  bytes: number;
  digest: string;
  artifactVersion: number;
  propertyId: string | null;
  instructionId: string | null;
  attributed: boolean;
  presentationVerified: boolean;
  presentedEventSeq: number;
  createdAt: number;
}

export interface PropertyResultShareRequest {
  propertyId: string;
  ownerKind: 'instruction' | 'property';
  ownerId: string;
  classification: 'generated_report' | 'correspondence' | 'property_media';
  mediaKind?: 'photo' | 'floor_plan' | 'map' | 'other';
  previewTicket: string;
  confirmedUnverifiedOrigin?: true;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const sha256 = /^[a-f0-9]{64}$/u;

/** Decode exact pinned references; verified rows carry the server-owned property binding. */
export function propertyResultReferences(
  value: unknown,
): readonly PropertyResultReference[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { results?: unknown }).results)) return [];
  return (value as { results: unknown[] }).results.filter((item): item is PropertyResultReference => {
    if (!item || typeof item !== 'object') return false;
    const candidate = item as Partial<PropertyResultReference>;
    const attribution = candidate.attributed === false
      ? candidate.propertyId === null && candidate.instructionId === null
      : candidate.attributed === true && candidate.presentationVerified === true
        && typeof candidate.propertyId === 'string'
        && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(candidate.propertyId)
        && (candidate.instructionId === null || typeof candidate.instructionId === 'string'
          && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(candidate.instructionId));
    return attribution && typeof candidate.presentationVerified === 'boolean'
      && typeof candidate.referenceId === 'string' && uuid.test(candidate.referenceId)
      && typeof candidate.filename === 'string' && candidate.filename.length > 0 && candidate.filename.length <= 512
      && typeof candidate.contentType === 'string' && candidate.contentType.length > 0 && candidate.contentType.length <= 256
      && typeof candidate.bytes === 'number' && Number.isSafeInteger(candidate.bytes) && candidate.bytes > 0
      && typeof candidate.digest === 'string' && sha256.test(candidate.digest)
      && typeof candidate.artifactVersion === 'number' && Number.isSafeInteger(candidate.artifactVersion) && candidate.artifactVersion > 0
      && typeof candidate.presentedEventSeq === 'number' && Number.isSafeInteger(candidate.presentedEventSeq) && candidate.presentedEventSeq >= 0
      && typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
      && candidate.createdAt > 0 && candidate.createdAt <= 8.64e15;
  });
}

/** Exact preview is invariant; only bound atomic presentations omit the origin warning. */
export function propertyResultShareRequest(
  propertyId: string,
  ownerKind: PropertyResultShareRequest['ownerKind'],
  ownerId: string,
  classification: PropertyResultShareRequest['classification'],
  mediaKind: PropertyResultShareRequest['mediaKind'],
  previewTicket: string,
  verifiedPresentation = false,
): PropertyResultShareRequest {
  return {
    propertyId,
    ownerKind,
    ownerId,
    classification,
    ...(classification === 'property_media' ? { mediaKind: mediaKind ?? 'other' } : {}),
    previewTicket,
    ...(verifiedPresentation ? {} : { confirmedUnverifiedOrigin: true as const }),
  };
}

/** Decode the bounded, server-authored private-file inventory without selecting an item. */
export function privatePropertyFiles(value: unknown): readonly PrivatePropertyFile[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { files?: unknown }).files)) return [];
  return (value as { files: unknown[] }).files.filter((item): item is PrivatePropertyFile => {
    if (!item || typeof item !== 'object') return false;
    const candidate = item as Partial<PrivatePropertyFile>;
    return typeof candidate.artifactId === 'string' && uuid.test(candidate.artifactId)
      && typeof candidate.filename === 'string' && candidate.filename.length > 0 && candidate.filename.length <= 512
      && typeof candidate.contentType === 'string' && candidate.contentType.length > 0 && candidate.contentType.length <= 256
      && typeof candidate.bytes === 'number' && Number.isSafeInteger(candidate.bytes) && candidate.bytes > 0
      && typeof candidate.digest === 'string' && sha256.test(candidate.digest)
      && typeof candidate.artifactVersion === 'number' && Number.isSafeInteger(candidate.artifactVersion) && candidate.artifactVersion > 0
      && typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
      && candidate.createdAt >= 0 && candidate.createdAt <= 8.64e15;
  });
}

/** Preview requests pin the same tuple the eventual share request must exact-match. */
export function privatePropertyFilePreviewPath(file: PrivatePropertyFile): string {
  const query = new URLSearchParams({
    artifactVersion: String(file.artifactVersion), digest: file.digest, bytes: String(file.bytes),
  });
  return `/property-files/${encodeURIComponent(file.artifactId)}/preview?${query.toString()}`;
}

export function propertyResultPreviewPath(sessionId: string, referenceId: string): string {
  return `/property-results/${encodeURIComponent(sessionId)}/${encodeURIComponent(referenceId)}/preview`;
}
