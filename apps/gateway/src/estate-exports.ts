import { estateCampaignContentSchema } from '../../../packages/estate-agents/src/contracts.js';

type Segment = 'brand' | 'campaign';
interface ExportFile { filename: string; kind: string; contentType: string }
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

function validFormat(file: ExportFile, segment: Segment): boolean {
  const format = segment === 'brand' ? brandFormats.get(file.filename) : campaignFormats.get(file.filename)
    ?? (/^(?:brochure|window-card)-preview(?:-page-[1-9]\d*)?\.png$/.test(file.filename) ? campaignPreview : undefined);
  return format?.[0] === file.kind && format[1] === file.contentType;
}

export function exportManifestComplete(files: readonly ExportFile[], segment: Segment): boolean {
  const names = new Set(files.map(file => file.filename));
  const required = segment === 'brand' ? requiredBrandPreviews : requiredCampaignExports;
  return names.size === files.length && files.every(file => validFormat(file, segment))
    && required.every(filename => names.has(filename));
}

const decoder = new TextDecoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function validDocx(bytes: Uint8Array, view: DataView): boolean {
  // The renderer writes a ZIP without archive comments. Inspect the central
  // directory for the two required OOXML parts without inflating the archive.
  const end = bytes.length - 22;
  if (end < 4 || view.getUint32(0, true) !== 0x04034b50 || view.getUint32(end, true) !== 0x06054b50) return false;
  const directorySize = view.getUint32(end + 12, true);
  const directoryOffset = view.getUint32(end + 16, true);
  if (directoryOffset < 4 || directorySize < 46 || directoryOffset + directorySize !== end
    || view.getUint32(directoryOffset, true) !== 0x02014b50) return false;
  const directory = decoder.decode(bytes.subarray(directoryOffset, end));
  return directory.includes('[Content_Types].xml') && directory.includes('word/document.xml');
}

export function validGeneratedExport(file: ExportFile, bytes: Uint8Array, segment: Segment): boolean {
  if (!bytes.length || !validFormat(file, segment)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (file.contentType) {
    case 'application/pdf':
      return decoder.decode(bytes.subarray(0, 8)).startsWith('%PDF-')
        && decoder.decode(bytes.subarray(-64)).trimEnd().endsWith('%%EOF');
    case docxType:
      return validDocx(bytes, view);
    case 'image/png':
      return bytes.length >= 45 && view.getBigUint64(0) === 0x89504e470d0a1a0an
        && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452
        && view.getBigUint64(bytes.length - 8) === 0x49454e44ae426082n;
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
