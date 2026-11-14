import { estateCampaignContentSchema } from '../../../packages/estate-agents/src/contracts.js';
import { inertDocxBytesValid, inertPdfBytesValid } from './brochure-contract.js';

type Segment = 'brand' | 'campaign' | 'social_video';
type VideoDuration = 30 | 60;
interface ExportFile { filename: string; kind: string; contentType: string }
interface DecodedExportFile extends ExportFile { bytes: Uint8Array }
type Format = readonly [kind: string, contentType: string];

const docxType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const brandPreview: Format = ['brand-preview', 'image/png'];
const campaignPreview: Format = ['preview', 'image/png'];
const requiredBrandPreviews = [
  'brand-brochure-preview.png', 'brand-window-preview.png',
  'brand-lettings-brochure-preview.png', 'brand-lettings-window-preview.png',
  'brand-social-square.png', 'brand-social-portrait.png',
] as const;
const brandFormats = new Map<string, Format>([
  ...requiredBrandPreviews.map(filename => [filename, brandPreview] as const),
  ['brand-specification.json', ['brand-specification', 'application/json']],
  ['brand-specification.md', ['brand-specification', 'text/markdown']],
]);
const campaignFormats = new Map<string, Format>([
  ['property-brochure.pdf', ['brochure', 'application/pdf']],
  ['property-brochure.docx', ['brochure', docxType]],
  ['window-card.pdf', ['window-card', 'application/pdf']],
  ['social-square.png', ['social', 'image/png']],
  ['social-portrait.png', ['social', 'image/png']],
  ['listing-copy.json', ['listing-copy', 'application/json']],
  ['social-captions.txt', ['social-copy', 'text/plain']],
  ['approval-email.txt', ['approval-email', 'text/plain']],
]);
const requiredCampaignExports = [...campaignFormats.keys()];
const videoMp4: Format = ['video', 'video/mp4'];
const videoCover: Format = ['video-cover', 'image/jpeg'];
const videoFormats = new Map<string, Format>([
  ['social-video-30.mp4', videoMp4],
  ['social-video-60.mp4', videoMp4],
  ['social-video-30-cover.jpg', videoCover],
  ['social-video-60-cover.jpg', videoCover],
  ['social-video-30-narration.mp3', ['video-narration', 'audio/mpeg']],
  ['social-video-60-narration.mp3', ['video-narration', 'audio/mpeg']],
  ['social-video-30-timing.json', ['video-narration-timing', 'application/json']],
  ['social-video-60-timing.json', ['video-narration-timing', 'application/json']],
  ['social-video-render-manifest.json', ['video-render-manifest', 'application/json']],
]);
const requiredVideoExports = (durations: readonly VideoDuration[]): string[] =>
  durations.flatMap(duration => [`social-video-${String(duration)}.mp4`, `social-video-${String(duration)}-cover.jpg`]);
/** Video artefacts that are committed for internal reuse but never exposed through public file routes. */
export const internalVideoKinds = new Set(['video-narration', 'video-narration-timing', 'video-render-manifest']);
export const publicVideoKinds = new Set(['video', 'video-cover']);
/** Exact filename → (kind, contentType) map for broker upload validation. */
export const videoOutputFormat = (filename: string): Format | undefined => videoFormats.get(filename);

function validFormat(file: ExportFile, segment: Segment): boolean {
  const format = segment === 'brand' ? brandFormats.get(file.filename) : segment === 'social_video' ? videoFormats.get(file.filename) : campaignFormats.get(file.filename)
    ?? (/^(?:brochure|window-card)-preview(?:-page-[1-9]\d*)?\.png$/.test(file.filename) ? campaignPreview : undefined);
  return format?.[0] === file.kind && format[1] === file.contentType;
}

export function exportManifestComplete(files: readonly ExportFile[], segment: Segment, durations?: readonly VideoDuration[]): boolean {
  const names = new Set(files.map(file => file.filename));
  if (names.size !== files.length || files.some(file => !validFormat(file, segment))) return false;
  if (segment === 'social_video') {
    const required = new Set(requiredVideoExports(durations ?? [30, 60]));
    // The manifest must contain exactly the requested variants: no unrequested MP4s or covers.
    return [...names].every(filename => required.has(filename) || !/\.(?:mp4|jpg)$/.test(filename))
      && [...required].every(filename => names.has(filename));
  }
  const required = segment === 'brand' ? requiredBrandPreviews : requiredCampaignExports;
  return required.every(filename => names.has(filename));
}

const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function jsonEqual(left:unknown,right:unknown):boolean{
  if(left===right)return true;
  if(Array.isArray(left)&&Array.isArray(right))return left.length===right.length&&left.every((value,index)=>jsonEqual(value,right[index]));
  if(typeof left!=='object'||left===null||Array.isArray(left)||typeof right!=='object'||right===null||Array.isArray(right))return false;
  const leftRecord=left as Record<string,unknown>,rightRecord=right as Record<string,unknown>,leftKeys=Object.keys(leftRecord).sort(),rightKeys=Object.keys(rightRecord).sort();
  return leftKeys.length===rightKeys.length&&leftKeys.every((key,index)=>key===rightKeys[index]&&jsonEqual(leftRecord[key],rightRecord[key]));
}

export function campaignExportsMatchContent(files:readonly DecodedExportFile[],content:unknown):boolean{
  const expected=estateCampaignContentSchema.safeParse(content);
  if(!expected.success)return false;
  const byName=new Map(files.map(file=>[file.filename,file]));
  try{
    const listing=byName.get('listing-copy.json');
    if(listing){const parsed=estateCampaignContentSchema.safeParse(JSON.parse(strictDecoder.decode(listing.bytes)));if(!parsed.success||!jsonEqual(parsed.data,expected.data))return false;}
    const captions=byName.get('social-captions.txt');
    if(captions&&strictDecoder.decode(captions.bytes)!==`${expected.data.socialCaptions.join('\n\n')}\n`)return false;
    const approval=byName.get('approval-email.txt');
    if(approval&&strictDecoder.decode(approval.bytes)!==`${expected.data.approvalEmail}\n`)return false;
    return true;
  }catch{return false;}
}

export function brandExportsMatchSpecification(files:readonly DecodedExportFile[],specification:unknown):boolean{
  const specificationFile=files.find(file=>file.filename==='brand-specification.json');
  if(!specificationFile)return true;
  try{return jsonEqual(JSON.parse(strictDecoder.decode(specificationFile.bytes)) as unknown,specification);}
  catch{return false;}
}

export async function validGeneratedExport(file: ExportFile, bytes: Uint8Array, segment: Segment): Promise<boolean> {
  if (!bytes.length || !validFormat(file, segment)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (file.contentType) {
    case 'application/pdf':
      return inertPdfBytesValid(bytes);
    case docxType:
      return inertDocxBytesValid(bytes);
    case 'image/png':
      return bytes.length >= 45 && view.getBigUint64(0) === 0x89504e470d0a1a0an
        && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452
        && view.getBigUint64(bytes.length - 8) === 0x49454e44ae426082n;
    case 'image/jpeg':
      return bytes.length >= 4 && view.getUint16(0) === 0xffd8 && (view.getUint8(2) & 0xff) === 0xff
        && view.getUint16(bytes.length - 2) === 0xffd9;
    case 'video/mp4':
      // An ISO base media file starts with a size-prefixed ftyp box.
      return bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
    case 'audio/mpeg':
      return bytes.length >= 4 && (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33
        || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0));
    default:
      try {
        const text = strictDecoder.decode(bytes).trim();
        if (!text || text.includes('\0')) return false;
        if (file.contentType !== 'application/json') return true;
        const value: unknown = JSON.parse(text);
        return segment === 'campaign' ? estateCampaignContentSchema.safeParse(value).success
          : Boolean(value && typeof value === 'object' && !Array.isArray(value));
      } catch { return false; }
  }
}
