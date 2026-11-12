import { z } from 'zod';
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFInvalidObject, PDFName,
  PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, type PDFObject,
} from 'pdf-lib';
import { cataloguePhotoRoomLabelPattern, isBrochureCataloguePhotoUrl } from './catalogue-photo';

// Preserve the union of the CRM brochure IDs and DSH's existing generic IDs.
// A slash remains deliberately excluded because job IDs are URL path segments.
export const brochureIdentifierSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/u);
const isoTimestamp = z.iso.datetime({ offset: true });
const hexDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceDigest = z.string().regex(/^(?:[a-f0-9]{64}|[A-Za-z0-9_-]{43})$/u);
const jsonObject = z.record(z.string(), z.unknown());
export const maximumBrochureAssetBytes = 20 * 1024 * 1024;

export const brochureAssetSchema = z.object({
  documentId: brochureIdentifierSchema,
  kind: z.enum(['photo', 'floor_plan', 'map', 'ber', 'planning', 'title', 'other']),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(100),
  bytes: z.number().int().nonnegative().max(maximumBrochureAssetBytes),
  digest: sourceDigest,
  storageKey: z.string().min(1).max(1024),
  version: z.number().int().positive(),
  authorised: z.literal(true),
}).strict();

export const crmBrochureSourceSchema = z.object({
  kind: z.literal('crm'),
  agencyId: brochureIdentifierSchema,
  brochureId: brochureIdentifierSchema,
  instructionId: brochureIdentifierSchema,
  instructionRevision: z.number().int().positive(),
  propertyId: brochureIdentifierSchema,
  propertyRevision: z.number().int().positive(),
}).strict();

export const cataloguePhotoSchema = z.object({
  url: z.string().max(2_000).refine(isBrochureCataloguePhotoUrl),
  roomLabel: z.string().trim().min(1).max(180).regex(cataloguePhotoRoomLabelPattern).optional(),
}).strict();

export const crmBrochureSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  source: crmBrochureSourceSchema,
  property: z.object({
    id: brochureIdentifierSchema,
    revision: z.number().int().positive(),
    address: z.string().min(1).max(1000),
    category: z.enum(['residential', 'commercial', 'agricultural', 'land', 'development']),
    factsStatus: z.literal('confirmed'),
    facts: jsonObject,
    evidence: z.array(z.object({
      field: z.string().min(1).max(200),
      status: z.enum(['verified', 'supplied', 'unknown']),
      source: z.string().max(500).nullable(),
    }).strict()).max(1000),
  }).strict(),
  instruction: z.object({
    id: brochureIdentifierSchema,
    revision: z.number().int().positive(),
    propertyId: brochureIdentifierSchema,
    serviceType: z.enum(['sale', 'letting']),
    status: z.enum(['instructed', 'preparing', 'marketing', 'under_offer', 'agreed', 'completed']),
    askingAmountCents: z.number().int().nonnegative().nullable(),
    priceQualifier: z.string().max(100).nullable(),
    rentFrequency: z.enum(['week', 'month', 'quarter', 'year']).nullable(),
    marketingApproved: z.literal(true),
    facts: jsonObject,
  }).strict(),
  assets: z.array(brochureAssetSchema).max(100),
  cataloguePhotos: z.array(cataloguePhotoSchema).max(24).optional(),
  cataloguePhotoUrls: z.array(z.string().max(2_000).refine(isBrochureCataloguePhotoUrl)).min(1).max(24).optional(),
  createdAt: isoTimestamp,
  createdBy: brochureIdentifierSchema,
}).strict().superRefine((snapshot, issue) => {
  if (snapshot.source.propertyId !== snapshot.property.id || snapshot.source.propertyRevision !== snapshot.property.revision) issue.addIssue({ code: 'custom', path: ['property'], message: 'Property identity and revision must match the source reference' });
  if (snapshot.source.instructionId !== snapshot.instruction.id || snapshot.source.instructionRevision !== snapshot.instruction.revision) issue.addIssue({ code: 'custom', path: ['instruction'], message: 'Instruction identity and revision must match the source reference' });
  if (snapshot.instruction.propertyId !== snapshot.property.id) issue.addIssue({ code: 'custom', path: ['instruction', 'propertyId'], message: 'Instruction must belong to the snapshotted property' });
  if (new Set(snapshot.assets.map(asset => asset.documentId)).size !== snapshot.assets.length) issue.addIssue({ code: 'custom', path: ['assets'], message: 'Each document may be selected once' });
  if (snapshot.assets.reduce((total, asset) => total + asset.bytes, 0) > maximumBrochureAssetBytes) issue.addIssue({ code: 'custom', path: ['assets'], message: 'Brochure source assets exceed the 20 MB renderer limit' });
  if (snapshot.cataloguePhotoUrls && new Set(snapshot.cataloguePhotoUrls).size !== snapshot.cataloguePhotoUrls.length) issue.addIssue({ code: 'custom', path: ['cataloguePhotoUrls'], message: 'Each gallery photo may be selected once' });
  if (snapshot.cataloguePhotos && new Set(snapshot.cataloguePhotos.map(photo => photo.url)).size !== snapshot.cataloguePhotos.length) issue.addIssue({ code: 'custom', path: ['cataloguePhotos'], message: 'Each gallery photo may be selected once' });
});

export type CrmBrochureSnapshot = z.infer<typeof crmBrochureSnapshotSchema>;

export const marketingAreaSchema = z.object({ squareMetres: z.number().positive() }).strict();
export const marketingBerSchema = z.object({
  rating: z.string().nullable(), number: z.string().nullable(), schemeVersion: z.string().nullable(),
  issueDate: z.string().nullable(), expiryDate: z.string().nullable(), epi: z.number().nonnegative().nullable(),
  exempt: z.boolean().nullable(), exemptionReason: z.string().nullable(),
}).strict();
export const marketingDetailsSchema = z.object({
  dwellingSubtype: z.string().nullable().optional(), bedrooms: z.number().int().nonnegative().nullable().optional(),
  bathrooms: z.number().int().nonnegative().nullable().optional(), receptionRooms: z.number().int().nonnegative().nullable().optional(),
  storeys: z.number().int().positive().nullable().optional(), furnishing: z.string().nullable().optional(),
  heating: z.array(z.string()).max(20).optional(), parking: z.string().nullable().optional(), outdoorSpace: z.string().nullable().optional(),
  accessibilityFeatures: z.array(z.string()).max(50).optional(), managementCompany: z.string().nullable().optional(),
  serviceChargeCents: z.number().int().nonnegative().nullable().optional(), useOrSubtype: z.string().nullable().optional(),
  floorAreas: z.array(z.object({ floor: z.string(), area: marketingAreaSchema }).strict()).max(100).optional(),
  permittedUse: z.string().nullable().optional(), fitOut: z.string().nullable().optional(), occupancy: z.string().nullable().optional(),
  commercialRatesCents: z.number().int().nonnegative().nullable().optional(), parkingAndLoading: z.string().nullable().optional(),
  buildingServices: z.array(z.string()).max(100).optional(), landUse: z.string().nullable().optional(), access: z.string().nullable().optional(),
  waterAndServices: z.array(z.string()).max(100).optional(), buildings: z.array(z.string()).max(100).optional(),
  boundaries: z.string().nullable().optional(), rightsAndRestrictions: z.array(z.string()).max(100).optional(),
  planningAuthority: z.string().nullable().optional(), planningReference: z.string().nullable().optional(),
  planningStatus: z.string().nullable().optional(), applicationDate: z.string().nullable().optional(),
  permissionDate: z.string().nullable().optional(), approvedUse: z.string().nullable().optional(),
  approvedUnitCount: z.number().int().nonnegative().nullable().optional(), servicing: z.string().nullable().optional(),
}).strict();
export const dshMarketingPropertySchema = z.object({
  id: brochureIdentifierSchema, revision: z.number().int().positive(), address: z.string().min(1).max(1000),
  category: z.enum(['residential', 'new_homes', 'commercial', 'farm', 'stud_farm', 'development_land']),
  marketingType: z.enum(['sale', 'letting']), price: z.number().nonnegative().nullable(),
  priceQualifier: z.string().max(100).nullable(), bedrooms: z.number().int().nonnegative().nullable(),
  bathrooms: z.number().int().nonnegative().nullable(), factsStatus: z.literal('confirmed'),
  facts: z.object({
    subtype: z.string().nullable(), description: z.string().nullable(), features: z.array(z.string()).max(200),
    services: z.array(z.string()).max(100), condition: z.string().nullable(), construction: z.string().nullable(),
    buildingArea: marketingAreaSchema.nullable(), landArea: marketingAreaSchema.nullable(), details: marketingDetailsSchema,
    ber: marketingBerSchema.nullable(), rentPeriod: z.enum(['week', 'month', 'quarter', 'year']).nullable(),
    saleMethod: z.enum(['private_treaty', 'auction_external', 'tender_external', 'not_applicable']).nullable(),
  }).strict(),
}).strict();

export const dshBrochureMarketingSchema = z.object({
  source: crmBrochureSourceSchema,
  property: dshMarketingPropertySchema,
  cataloguePhotos: z.array(cataloguePhotoSchema).max(24).optional(),
  cataloguePhotoUrls: z.array(z.string().max(2_000).refine(isBrochureCataloguePhotoUrl)).min(1).max(24).optional(),
}).strict().superRefine((marketing, issue) => {
  if (marketing.source.propertyId !== marketing.property.id || marketing.source.propertyRevision !== marketing.property.revision) {
    issue.addIssue({ code: 'custom', path: ['property'], message: 'Property identity and revision must match the source reference' });
  }
  if (marketing.cataloguePhotoUrls && new Set(marketing.cataloguePhotoUrls).size !== marketing.cataloguePhotoUrls.length) issue.addIssue({ code: 'custom', path: ['cataloguePhotoUrls'], message: 'Each gallery photo may be selected once' });
  if (marketing.cataloguePhotos && new Set(marketing.cataloguePhotos.map(photo => photo.url)).size !== marketing.cataloguePhotos.length) issue.addIssue({ code: 'custom', path: ['cataloguePhotos'], message: 'Each gallery photo may be selected once' });
});

export type DshBrochureMarketing = z.infer<typeof dshBrochureMarketingSchema>;

export const dshBrochureRenderRequestSchema = z.object({
  schemaVersion: z.literal(1),
  idempotencyKey: z.string().min(8).max(200),
  requestedBy: brochureIdentifierSchema,
  marketing: dshBrochureMarketingSchema,
  assets: z.array(z.object({
    id: brochureIdentifierSchema,
    filename: z.string().min(1).max(255),
    kind: brochureAssetSchema.shape.kind,
    contentType: z.string().min(1).max(100),
    bytes: z.number().int().nonnegative().max(maximumBrochureAssetBytes),
    digest: sourceDigest,
    dataBase64: z.string().min(1),
  }).strict()).max(100),
}).strict().superRefine((request, issue) => {
  if (new Set(request.assets.map(asset => asset.id)).size !== request.assets.length) issue.addIssue({ code: 'custom', path: ['assets'], message: 'Render asset identifiers must be unique' });
  if (request.assets.reduce((total, asset) => total + asset.bytes, 0) > maximumBrochureAssetBytes) issue.addIssue({ code: 'custom', path: ['assets'], message: 'Brochure source assets exceed the 20 MB renderer limit' });
});

export const dshBrandSnapshotSchema = z.object({
  id: brochureIdentifierSchema,
  version: z.number().int().positive(),
  revision: z.number().int().positive(),
  status: z.literal('active'),
  specification: jsonObject,
  digest: hexDigest,
}).strict();

const docxContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const rendererArtifactKindSchema = z.enum([
  'brochure', 'window_card', 'social', 'social_copy', 'preview', 'listing_data', 'approval_email',
]);
const fixedRendererFormats = new Map<string, readonly [z.infer<typeof rendererArtifactKindSchema>, string]>([
  ['property-brochure.pdf', ['brochure', 'application/pdf']],
  ['property-brochure.docx', ['brochure', docxContentType]],
  ['window-card.pdf', ['window_card', 'application/pdf']],
  ['social-square.png', ['social', 'image/png']],
  ['social-portrait.png', ['social', 'image/png']],
  ['listing-copy.json', ['listing_data', 'application/json']],
  ['social-captions.txt', ['social_copy', 'text/plain']],
  ['approval-email.txt', ['approval_email', 'text/plain']],
]);
const requiredRendererFilenames = [...fixedRendererFormats.keys()];
const previewFilename = /^(?:brochure|window-card)-preview(?:-page-[1-9]\d*)?\.png$/u;

function rendererFormatMatches(value: {
  filename: string; kind: z.infer<typeof rendererArtifactKindSchema>; contentType: string;
}): boolean {
  const format = fixedRendererFormats.get(value.filename)
    ?? (previewFilename.test(value.filename) ? ['preview', 'image/png'] as const : undefined);
  return format?.[0] === value.kind && format[1] === value.contentType;
}

export const rendererArtifactSchema = z.object({
  id: brochureIdentifierSchema,
  kind: rendererArtifactKindSchema,
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(100),
  digest: hexDigest,
  dataBase64: z.string().min(1),
}).strict().refine(rendererFormatMatches, {
  message: 'Artifact filename, kind and content type must match the versioned renderer manifest',
});

const pdfActiveNames = new Set([
  'JavaScript', 'JS', 'OpenAction', 'AA', 'Launch', 'URI', 'GoTo', 'GoToR', 'GoToE',
  'GoTo3DView', 'Named', 'Rendition', 'Sound', 'Movie', 'Hide', 'SetOCGState',
  'SubmitForm', 'ResetForm', 'ImportData', 'Thread', 'RichMedia', 'EmbeddedFile',
  'EmbeddedFiles', 'Filespec', 'EF', 'AF', 'Collection', '3D', 'AcroForm', 'XFA',
]);
const pdfActiveNamePattern = /\/(?:JavaScript|JS|OpenAction|AA|Launch|URI|GoTo|GoToR|GoToE|GoTo3DView|Named|Rendition|Sound|Movie|Hide|SetOCGState|SubmitForm|ResetForm|ImportData|Thread|RichMedia|EmbeddedFile|EmbeddedFiles|Filespec|EF|AF|Collection|3D|AcroForm|XFA)(?![A-Za-z0-9_])/iu;
const docxActivePart = /(?:^|\/)(?:vbaProject\.bin|activeX\/|embeddings\/|customUI\/)/iu;
const docxRelationship = /\.rels$/iu;
const docxInspectionLimit = 2 * 1024 * 1024;
const pdfIndirectObjectLimit = 10_000;
const pdfObjectGraphNodeLimit = 100_000;
const pdfParsedTextLimit = 8 * 1024 * 1024;
const pdfPageLimit = 1_000;
const pdfStructuralStreamLimit = 100;
const pdfDecodedStructuralStreamLimit = 4 * 1024 * 1024;

function normalisePdfNames(value: string): string {
  return value.replace(/#([0-9a-f]{2})/giu, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)));
}

async function boundedInflate(compressed: Uint8Array,format:'deflate'|'deflate-raw',maximum:number):Promise<Uint8Array|undefined>{
  try{
    const input=new Response(compressed).body;if(!input)return undefined;
    const reader=input.pipeThrough(new DecompressionStream(format)).getReader(),chunks:Uint8Array[]=[];let total=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>maximum){await reader.cancel();return undefined;}chunks.push(value);}}
    finally{reader.releaseLock();}
    const output=new Uint8Array(total);let cursor=0;for(const chunk of chunks){output.set(chunk,cursor);cursor+=chunk.length;}return output;
  }catch{return undefined;}
}

interface PdfEnvelope {
  objectIds: Set<string>;
  structuralContainerIds: Set<string>;
  compressedObjectIds: Set<string>;
  rootId: string;
}

interface PdfStructuralStream {
  id: string;
  kind: 'ObjStm' | 'XRef';
  headerOffset: number;
  compressedObjectIds: Set<string>;
  compressedObjectOrder: string[];
  xrefEntries?: Map<number, { type: 0 } | { type: 1; id: string; offset: number } | { type: 2; id: string; containerId: string; index: number }>;
  rootId?: string;
}

function pdfUnsignedInteger(bytes: Uint8Array, offset: number, width: number): number | undefined {
  let value = 0;
  for (let index = 0; index < width; index += 1) {
    value = value * 256 + bytes[offset + index]!;
    if (!Number.isSafeInteger(value)) return undefined;
  }
  return value;
}

async function pdfStructuralStreams(bytes: Uint8Array, raw: string): Promise<PdfStructuralStream[] | undefined> {
  const normalised = normalisePdfNames(raw);
  const expected = [...normalised.matchAll(/\/Type\s*\/(?:ObjStm|XRef)(?![A-Za-z0-9_])/gu)].length;
  const named = [...normalised.matchAll(/\/(?:ObjStm|XRef)(?![A-Za-z0-9_])/gu)].length;
  if (named !== expected || /\/Type\s+\d+\s+\d+\s+R(?![A-Za-z0-9_])/u.test(normalised)) return undefined;
  const streams: PdfStructuralStream[] = [];
  const structuralIds = new Set<string>();
  const allCompressedIds = new Set<string>();
  let decodedTotal = 0;
  let advertisedObjects = 0;
  const pattern = /(?:^|[\r\n])[ \t]*(\d+)[ \t]+(\d+)[ \t]+obj\s*<<([\s\S]{0,16384}?)>>\s*stream\r?\n/gu;
  for (const match of raw.matchAll(pattern)) {
    const dictionary = normalisePdfNames(match[3]!);
    const type = /\/Type\s*\/(ObjStm|XRef)(?![A-Za-z0-9_])/u.exec(dictionary)?.[1] as PdfStructuralStream['kind'] | undefined;
    if (!type) continue;
    const length = /\/Length\s+(\d+)(?!\d)(?!\s+\d+\s+R)/u.exec(dictionary);
    if (!length) return undefined;
    const size = Number(length[1]);
    const start = match.index + match[0].length;
    const end = start + size;
    if (!Number.isSafeInteger(size) || size < 1 || end > bytes.length
      || !/^\r?\n?endstream(?![A-Za-z0-9_])/u.test(raw.slice(end, end + 32))) return undefined;
    let decoded = bytes.subarray(start, end);
    if (/\/Filter\s*(?:\/FlateDecode|\[\s*\/FlateDecode\s*\])/u.test(dictionary)) {
      const inflated = await boundedInflate(decoded, 'deflate', pdfDecodedStructuralStreamLimit);
      if (!inflated) return undefined;
      decoded = inflated;
    } else if (/\/Filter(?![A-Za-z0-9_])/u.test(dictionary)) return undefined;
    decodedTotal += decoded.length;
    if (decodedTotal > pdfDecodedStructuralStreamLimit
      || streams.length >= pdfStructuralStreamLimit) return undefined;
    const decodedText = normalisePdfNames(new TextDecoder('latin1').decode(decoded));
    if (pdfActiveNamePattern.test(decodedText)) return undefined;
    const headerOffset = match.index + (/^[\r\n]/u.test(match[0]) ? 1 : 0);
    const id = `${match[1]}:${match[2]}`;
    if (structuralIds.has(id)) return undefined;
    structuralIds.add(id);
    const compressedObjectIds = new Set<string>();
    const compressedObjectOrder: string[] = [];
    let xrefEntries: PdfStructuralStream['xrefEntries'];
    let rootId: string | undefined;
    if (type === 'ObjStm') {
      const count = Number(/\/N\s+(\d+)(?!\d)/u.exec(dictionary)?.[1]);
      const first = Number(/\/First\s+(\d+)(?!\d)/u.exec(dictionary)?.[1]);
      if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(first) || first < 1
        || first > decoded.length || advertisedObjects + count > pdfIndirectObjectLimit) return undefined;
      const header = new TextDecoder('latin1').decode(decoded.subarray(0, first)).trim();
      const values = header ? header.split(/\s+/u).map(Number) : [];
      if (values.length !== count * 2 || values.some(value => !Number.isSafeInteger(value) || value < 0)) return undefined;
      let priorOffset = -1;
      for (let index = 0; index < values.length; index += 2) {
        const objectNumber = values[index]!, objectOffset = values[index + 1]!;
        if (objectNumber < 1 || objectOffset <= priorOffset || first + objectOffset >= decoded.length) return undefined;
        priorOffset = objectOffset;
        const objectId = `${objectNumber}:0`;
        if (allCompressedIds.has(objectId)) return undefined;
        allCompressedIds.add(objectId); compressedObjectIds.add(objectId); compressedObjectOrder.push(objectId);
      }
      advertisedObjects += count;
    } else {
      const size = Number(/\/Size\s+(\d+)(?!\d)/u.exec(dictionary)?.[1]);
      const root = /\/Root\s+(\d+)\s+(\d+)\s+R(?![A-Za-z0-9_])/u.exec(dictionary);
      const widths = /\/W\s*\[([^\]]{1,128})\]/u.exec(dictionary)?.[1]?.trim().split(/\s+/u).map(Number);
      const indexMatch = /\/Index\s*\[([^\]]{1,4096})\]/u.exec(dictionary);
      if (!Number.isSafeInteger(size) || size < 1 || size > pdfIndirectObjectLimit + 1 || !root
        || !widths || widths.length !== 3 || widths.some(value => !Number.isSafeInteger(value) || value < 0 || value > 8)
        || widths.reduce((sum, value) => sum + value, 0) < 1) return undefined;
      rootId = `${root[1]}:${root[2]}`;
      const ranges = indexMatch ? indexMatch[1]!.trim().split(/\s+/u).map(Number) : [0, size];
      if (!ranges.length || ranges.length % 2 !== 0 || ranges.length / 2 > 256
        || ranges.some(value => !Number.isSafeInteger(value) || value < 0)) return undefined;
      let entries = 0;
      for (let index = 0; index < ranges.length; index += 2) {
        const startObject = ranges[index]!, count = ranges[index + 1]!;
        if (count < 1 || startObject + count > size) return undefined;
        entries += count;
      }
      if (entries > pdfIndirectObjectLimit + 1
        || decoded.length !== entries * widths.reduce((sum, value) => sum + value, 0)) return undefined;
      xrefEntries = new Map();
      const rowWidth = widths.reduce((sum, value) => sum + value, 0);
      let row = 0;
      for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex += 2) {
        const startObject = ranges[rangeIndex]!, count = ranges[rangeIndex + 1]!;
        for (let rangeOffset = 0; rangeOffset < count; rangeOffset += 1) {
          const objectNumber = startObject + rangeOffset;
          if (xrefEntries.has(objectNumber)) return undefined;
          const base = row * rowWidth;
          const typeField = widths[0] === 0 ? 1 : pdfUnsignedInteger(decoded, base, widths[0]!);
          const second = pdfUnsignedInteger(decoded, base + widths[0]!, widths[1]!);
          const third = pdfUnsignedInteger(decoded, base + widths[0]! + widths[1]!, widths[2]!);
          if (typeField === undefined || second === undefined || third === undefined) return undefined;
          if (typeField === 0) xrefEntries.set(objectNumber, { type: 0 });
          else if (typeField === 1) xrefEntries.set(objectNumber, {
            type: 1, id: `${objectNumber}:${third}`, offset: second,
          });
          else if (typeField === 2) xrefEntries.set(objectNumber, {
            type: 2, id: `${objectNumber}:0`, containerId: `${second}:0`, index: third,
          });
          else return undefined;
          row += 1;
        }
      }
    }
    streams.push({ id, kind: type, headerOffset, compressedObjectIds, compressedObjectOrder, xrefEntries, rootId });
  }
  if (streams.filter(stream => stream.kind === 'XRef').length > 1) return undefined;
  return streams.length === expected ? streams : undefined;
}

function rawPdfObjectIds(raw: string): Set<string> | undefined {
  let globalHeaders = 0;
  for (const _match of raw.matchAll(/(?:^|[^0-9])(\d+)[ \t\r\n\f\0]+(\d+)[ \t\r\n\f\0]+obj(?:[ \t\r\n\f\0]|$)/gu)) {
    globalHeaders += 1;
    if (globalHeaders > pdfIndirectObjectLimit) return undefined;
  }
  const objectIds = new Set<string>();
  for (const match of raw.matchAll(/(?:^|[\r\n])[ \t]*(\d+)[ \t]+(\d+)[ \t]+obj(?:\s|$)/gu)) {
    const id = `${match[1]}:${match[2]}`;
    if (objectIds.has(id)) return undefined;
    objectIds.add(id);
    if (objectIds.size > pdfIndirectObjectLimit) return undefined;
  }
  return objectIds.size ? objectIds : undefined;
}

function xrefStreamMatchesObjects(
  raw: string,
  stream: PdfStructuralStream,
  objectIds: Set<string>,
  structuralStreams: PdfStructuralStream[],
): boolean {
  const entries = stream.xrefEntries;
  if (!entries) return false;
  const direct = new Map<string, number>();
  for (const match of raw.matchAll(/(?:^|[\r\n])[ \t]*(\d+)[ \t]+(\d+)[ \t]+obj(?:\s|$)/gu)) {
    const offset = match.index + (/^[\r\n]/u.test(match[0]) ? 1 : 0);
    direct.set(`${match[1]}:${match[2]}`, offset);
  }
  const compressed = new Map<string, { containerId: string; index: number }>();
  for (const container of structuralStreams.filter(candidate => candidate.kind === 'ObjStm')) {
    for (let index = 0; index < container.compressedObjectOrder.length; index += 1) {
      compressed.set(container.compressedObjectOrder[index]!, { containerId: container.id, index });
    }
  }
  const liveEntries = [...entries.values()].filter(entry => entry.type !== 0);
  if (liveEntries.length !== objectIds.size + compressed.size) return false;
  for (const [id, offset] of direct) {
    const objectNumber = Number(id.split(':')[0]);
    const entry = entries.get(objectNumber);
    if (!entry || entry.type !== 1 || entry.id !== id || entry.offset !== offset) return false;
  }
  for (const [id, location] of compressed) {
    const objectNumber = Number(id.split(':')[0]);
    const entry = entries.get(objectNumber);
    if (!entry || entry.type !== 2 || entry.id !== id
      || entry.containerId !== location.containerId || entry.index !== location.index) return false;
  }
  return liveEntries.every(entry => entry.type === 1 ? direct.has(entry.id) : compressed.has(entry.id));
}

function classicPdfRoot(raw: string, offset: number, objectIds: Set<string>): string | undefined {
  const tail = raw.slice(offset);
  const trailerMarker = /(?:\r\n|\r|\n)trailer(?:\r\n|\r|\n)/u.exec(tail);
  if (!trailerMarker) return undefined;
  const lines = tail.slice(0, trailerMarker.index).split(/\r\n|\r|\n/u);
  if (lines.shift()?.trim() !== 'xref') return undefined;
  const inUse = new Set<string>();
  let listed = 0;
  while (lines.length) {
    const line = lines.shift()!.trim();
    if (!line) continue;
    const subsection = /^(\d+)\s+(\d+)$/u.exec(line);
    if (!subsection) return undefined;
    const start = Number(subsection[1]), count = Number(subsection[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count < 1
      || start + count > pdfIndirectObjectLimit + 1 || listed + count > pdfIndirectObjectLimit + 1) return undefined;
    listed += count;
    for (let index = 0; index < count; index += 1) {
      const entry = /^(\d{10})\s+(\d{5})\s+([fn])\s*$/u.exec(lines.shift() ?? '');
      if (!entry) return undefined;
      if (entry[3] === 'f') continue;
      const objectNumber = start + index, generation = Number(entry[2]), objectOffset = Number(entry[1]);
      const id = `${objectNumber}:${generation}`;
      if (inUse.has(id) || !Number.isSafeInteger(objectOffset) || objectOffset < 0
        || !new RegExp(`^${objectNumber}\\s+${generation}\\s+obj(?:\\s|$)`, 'u').test(raw.slice(objectOffset))) return undefined;
      inUse.add(id);
    }
  }
  const trailer = tail.slice(trailerMarker.index + trailerMarker[0].length);
  const parsed = /^\s*<<([\s\S]{1,16384}?)>>\s*startxref\s+(\d+)\s*%%EOF\s*$/u.exec(trailer);
  if (!parsed || Number(parsed[2]) !== offset) return undefined;
  const dictionary = normalisePdfNames(parsed[1]!);
  const size = Number(/\/Size\s+(\d+)(?!\d)/u.exec(dictionary)?.[1]);
  const root = /\/Root\s+(\d+)\s+(\d+)\s+R(?![A-Za-z0-9_])/u.exec(dictionary);
  if (!Number.isSafeInteger(size) || size < 1 || size > pdfIndirectObjectLimit + 1 || !root) return undefined;
  const rootId = `${root[1]}:${root[2]}`;
  const maximumObject = Math.max(...[...objectIds].map(id => Number(id.split(':')[0])));
  if (size <= maximumObject || !inUse.has(rootId) || inUse.size !== objectIds.size
    || [...objectIds].some(id => !inUse.has(id))) return undefined;
  return rootId;
}

async function strictPdfEnvelope(bytes: Uint8Array): Promise<PdfEnvelope | undefined> {
  if (!bytes.length || bytes.length > maximumBrochureAssetBytes) return undefined;
  const raw = new TextDecoder('latin1').decode(bytes);
  if (!raw.startsWith('%PDF-')) return undefined;
  const normalised = normalisePdfNames(raw);
  // Renderer PDFs are newly created. Incremental updates and encryption add
  // ambiguity without providing a brochure feature, so fail closed.
  if (/\/(?:Prev|Encrypt)(?![A-Za-z0-9_])/iu.test(normalised)) return undefined;
  const starts = [...raw.matchAll(/(?:^|[\r\n])startxref\s+(\d+)\s*(?=%%EOF)/gu)];
  const eof = [...raw.matchAll(/%%EOF/gu)];
  if (starts.length !== 1 || eof.length !== 1 || !/%%EOF\s*$/u.test(raw)) return undefined;
  const structuralStreams = await pdfStructuralStreams(bytes, raw);
  if (!structuralStreams) return undefined;
  const objectIds = rawPdfObjectIds(raw);
  if (!objectIds) return undefined;
  const compressedObjectIds = new Set(structuralStreams.flatMap(stream => [...stream.compressedObjectIds]));
  if ([...compressedObjectIds].some(id => objectIds.has(id))) return undefined;
  const offset = Number(starts[0]![1]);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= raw.length) return undefined;
  const classicXref = /^xref(?:\s|$)/u.test(raw.slice(offset));
  const streamXref = structuralStreams.find(stream => stream.kind === 'XRef' && stream.headerOffset === offset);
  if (!classicXref && !streamXref) return undefined;
  if (classicXref && structuralStreams.some(stream => stream.kind === 'ObjStm')) return undefined;
  if (streamXref && !xrefStreamMatchesObjects(raw, streamXref, objectIds, structuralStreams)) return undefined;
  const rootId = classicXref ? classicPdfRoot(raw, offset, objectIds) : streamXref?.rootId;
  if (!rootId) return undefined;
  const structuralContainerIds = new Set(structuralStreams.map(stream => stream.id));
  return { objectIds, structuralContainerIds, compressedObjectIds, rootId };
}

function boundedPdfPageCount(document: PDFDocument): number | undefined {
  const pagesRef = document.catalog.get(PDFName.of('Pages'));
  if (!(pagesRef instanceof PDFRef)) return undefined;
  const seen = new Set<string>();
  function visit(ref: PDFRef, parent: PDFRef | undefined, depth: number): number | undefined {
    if (depth > 64 || seen.has(ref.tag) || seen.size >= pdfPageLimit * 2) return undefined;
    seen.add(ref.tag);
    const node = document.context.lookupMaybe(ref, PDFDict);
    if (!node) return undefined;
    const type = node.lookupMaybe(PDFName.of('Type'), PDFName)?.decodeText();
    const declaredParent = node.get(PDFName.of('Parent'));
    if (parent ? !(declaredParent instanceof PDFRef) || declaredParent.tag !== parent.tag : declaredParent !== undefined) return undefined;
    if (type === 'Page') {
      return 1;
    }
    if (type !== 'Pages') return undefined;
    const count = node.lookupMaybe(PDFName.of('Count'), PDFNumber)?.asNumber();
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (!Number.isSafeInteger(count) || count! < 1 || count! > pdfPageLimit || !kids || kids.size() < 1
      || kids.size() > pdfPageLimit) return undefined;
    let pages = 0;
    for (let index = 0; index < kids.size(); index += 1) {
      const child = kids.get(index);
      if (!(child instanceof PDFRef)) return undefined;
      const childPages = visit(child, ref, depth + 1);
      if (childPages === undefined || pages + childPages > pdfPageLimit) return undefined;
      pages += childPages;
    }
    return pages === count ? pages : undefined;
  }
  const pages = visit(pagesRef, undefined, 0);
  return pages && pages >= 1 ? pages : undefined;
}

function parsedPdfGraphInert(document: PDFDocument, envelope: PdfEnvelope): boolean {
  const objects = document.context.enumerateIndirectObjects();
  if (!objects.length || objects.length > pdfIndirectObjectLimit) return false;
  const parsedRefs = new Set(objects.map(([ref]) => `${ref.objectNumber}:${ref.generationNumber}`));
  const directIds = new Set([...envelope.objectIds].filter(id => !envelope.structuralContainerIds.has(id)));
  const expectedRefs = new Set([...directIds, ...envelope.compressedObjectIds]);
  if (parsedRefs.size !== expectedRefs.size || [...expectedRefs].some(id => !parsedRefs.has(id))) return false;
  if (!(document.context.trailerInfo.Root instanceof PDFRef)
    || `${document.context.trailerInfo.Root.objectNumber}:${document.context.trailerInfo.Root.generationNumber}` !== envelope.rootId
    || document.catalog.get(PDFName.of('Type')) !== PDFName.of('Catalog')) return false;
  if (boundedPdfPageCount(document) === undefined) return false;

  const seen = new WeakSet<object>();
  const pending: PDFObject[] = objects.map(([, object]) => object);
  let nodes = 0;
  let parsedText = 0;
  while (pending.length) {
    const object = pending.pop()!;
    nodes += 1;
    if (nodes > pdfObjectGraphNodeLimit) return false;
    if (object instanceof PDFRef) {
      if (object.objectNumber !== 0 && !parsedRefs.has(`${object.objectNumber}:${object.generationNumber}`)) return false;
      continue;
    }
    if (object instanceof PDFInvalidObject) return false;
    if (object instanceof PDFName) {
      const name = object.decodeText();
      parsedText += name.length;
      if (pdfActiveNames.has(name) || name === 'ObjStm' || name === 'XRef') return false;
      continue;
    }
    if (object instanceof PDFString || object instanceof PDFHexString) {
      parsedText += object.sizeInBytes();
      if (parsedText > pdfParsedTextLimit) return false;
      continue;
    }
    if (seen.has(object)) continue;
    seen.add(object);
    if (object instanceof PDFStream) {
      if (!(object instanceof PDFRawStream)) return false;
      pending.push(object.dict);
    } else if (object instanceof PDFDict) {
      const dictionaryType = object.lookupMaybe(PDFName.of('Type'), PDFName)?.decodeText();
      for (const [key, value] of object.entries()) {
        if (key.decodeText() === 'Trans'
          && (dictionaryType !== 'Page' || !(value instanceof PDFDict) || value.entries().length !== 0)) return false;
        if (value instanceof PDFName && value.decodeText() === 'Trans') return false;
        pending.push(key, value);
      }
    } else if (object instanceof PDFArray) {
      for (let index = 0; index < object.size(); index += 1) pending.push(object.get(index));
    }
    if (parsedText > pdfParsedTextLimit) return false;
  }
  return true;
}

export async function inertPdfBytesValid(bytes: Uint8Array): Promise<boolean> {
  const envelope = await strictPdfEnvelope(bytes);
  if (!envelope) return false;
  try {
    const document = await PDFDocument.load(bytes, {
      ignoreEncryption: false, parseSpeed: 100, throwOnInvalidObject: true, updateMetadata: false, capNumbers: true,
    });
    return !document.isEncrypted && parsedPdfGraphInert(document, envelope);
  } catch {
    return false;
  }
}

interface ZipEntry { name: string; method: number; flags: number; compressedSize: number; size: number; offset: number }

function docxEntries(bytes: Uint8Array, view: DataView): ZipEntry[] | undefined {
  const end = bytes.length - 22;
  if (end < 4 || view.getUint32(0, true) !== 0x04034b50 || view.getUint32(end, true) !== 0x06054b50) return undefined;
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryOffset = view.getUint32(end + 16, true);
  if (!count || directoryOffset < 4 || directorySize < 46 || directoryOffset + directorySize !== end) return undefined;
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let cursor = directoryOffset;
  while (cursor < end) {
    if (cursor + 46 > end || view.getUint32(cursor, true) !== 0x02014b50) return undefined;
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const size = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const offset = view.getUint32(cursor + 42, true);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (!nameLength || next > end || flags & 1 || ![0, 8].includes(method)) return undefined;
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..') || names.has(name)) return undefined;
    names.add(name);
    entries.push({ name, method, flags, compressedSize, size, offset });
    cursor = next;
  }
  return cursor === end && entries.length === count ? entries : undefined;
}

async function docxEntryBytes(bytes: Uint8Array, view: DataView, entry: ZipEntry): Promise<Uint8Array | undefined> {
  if (entry.size > docxInspectionLimit || entry.offset + 30 > bytes.length || view.getUint32(entry.offset, true) !== 0x04034b50) return undefined;
  const nameLength = view.getUint16(entry.offset + 26, true);
  const extraLength = view.getUint16(entry.offset + 28, true);
  const start = entry.offset + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > bytes.length) return undefined;
  const compressed = bytes.subarray(start, end);
  if (entry.method === 0) return compressed.length === entry.size ? compressed : undefined;
  try {
    const inflated=await boundedInflate(compressed,'deflate-raw',entry.size);
    return inflated?.length===entry.size?inflated:undefined;
  } catch {
    return undefined;
  }
}

export async function inertDocxBytesValid(bytes: Uint8Array): Promise<boolean> {
  if (!bytes.length) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = docxEntries(bytes, view);
  if (!entries) return false;
  const names = new Set(entries.map(entry => entry.name));
  if (!names.has('[Content_Types].xml') || !names.has('word/document.xml')
    || entries.some(entry => docxActivePart.test(entry.name))) return false;
  const inspected = entries.filter(entry => entry.name === '[Content_Types].xml' || docxRelationship.test(entry.name));
  if (inspected.reduce((total, entry) => total + entry.size, 0) > docxInspectionLimit) return false;
  for (const entry of inspected) {
    const content = await docxEntryBytes(bytes, view, entry);
    if (!content) return false;
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(content); } catch { return false; }
    if (/<!DOCTYPE|<!ENTITY/iu.test(text)
      || /(?:macroEnabled|vbaProject|activeX|oleObject)/iu.test(text)
      || /TargetMode\s*=\s*["']External["']/iu.test(text)) return false;
  }
  return true;
}

export async function rendererArtifactBytesValid(
  artifact: Pick<z.infer<typeof rendererArtifactSchema>, 'filename' | 'kind' | 'contentType'>,
  bytes: Uint8Array,
): Promise<boolean> {
  if (!bytes.length || !rendererFormatMatches(artifact)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (artifact.contentType === 'application/pdf') {
    return inertPdfBytesValid(bytes);
  }
  if (artifact.contentType === docxContentType) {
    return inertDocxBytesValid(bytes);
  }
  if (artifact.contentType === 'image/png') {
    return bytes.length >= 45 && view.getBigUint64(0) === 0x89504e470d0a1a0an
      && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452
      && view.getBigUint64(bytes.length - 8) === 0x49454e44ae426082n;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes).trim();
    if (!text || [...text].some(character => {
      const code = character.codePointAt(0)!;
      return code === 127 || code >= 128 && code <= 159 || code < 32 && ![9, 10, 13].includes(code);
    })) return false;
    if (artifact.contentType !== 'application/json') return artifact.contentType === 'text/plain';
    const value: unknown = JSON.parse(text);
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  } catch {
    return false;
  }
}

export const rendererIssueSchema = z.object({
  code: z.string().min(1).max(100),
  message: z.string().min(1).max(1000),
  blocking: z.boolean(),
}).strict();

const readyRenderResponseSchema = z.object({
  status: z.literal('ready'), jobId: brochureIdentifierSchema, brand: dshBrandSnapshotSchema,
  artifacts: z.array(rendererArtifactSchema).min(1).max(100),
  issues: z.array(rendererIssueSchema).max(200).default([]),
}).strict().superRefine((result, issue) => {
  if (new Set(result.artifacts.map(artifact => artifact.id)).size !== result.artifacts.length) issue.addIssue({ code: 'custom', path: ['artifacts'], message: 'Artifact identifiers must be unique' });
  if (new Set(result.artifacts.map(artifact => artifact.filename)).size !== result.artifacts.length) issue.addIssue({ code: 'custom', path: ['artifacts'], message: 'Artifact filenames must be unique' });
  const kinds = new Set(result.artifacts.map(artifact => artifact.kind));
  if (!kinds.has('brochure') || !kinds.has('preview')) issue.addIssue({ code: 'custom', path: ['artifacts'], message: 'A final brochure and preview are required' });
  const filenames = new Set(result.artifacts.map(artifact => artifact.filename));
  if (!requiredRendererFilenames.every(filename => filenames.has(filename))) {
    issue.addIssue({ code: 'custom', path: ['artifacts'], message: 'The complete versioned renderer manifest is required' });
  }
  if (result.issues.some(item => item.blocking)) issue.addIssue({ code: 'custom', path: ['issues'], message: 'Blocking renderer issues must use the blocked response' });
});

const blockedRenderResponseSchema = z.object({
  status: z.literal('blocked'), jobId: brochureIdentifierSchema, brand: dshBrandSnapshotSchema,
  issues: z.array(rendererIssueSchema).min(1).max(200),
}).strict().superRefine((result, issue) => {
  if (!result.issues.some(item => item.blocking)) issue.addIssue({ code: 'custom', path: ['issues'], message: 'A blocked response requires at least one blocking issue' });
});

export const dshBrochureRenderResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted'), jobId: brochureIdentifierSchema, brand: dshBrandSnapshotSchema }).strict(),
  readyRenderResponseSchema,
  blockedRenderResponseSchema,
  z.object({ status: z.literal('failed'), jobId: brochureIdentifierSchema.nullable(), error: z.string().min(1).max(1000) }).strict(),
]);

export type DshBrochureRenderRequest = z.infer<typeof dshBrochureRenderRequestSchema>;
export type DshBrochureRenderResponse = z.infer<typeof dshBrochureRenderResponseSchema>;
