import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import type { Env } from './types.js';

export const maxBrochureStyleBytes = 200 * 1024;
const colour = z.string().regex(/^#[a-f0-9]{6}$/iu);
const name = z.string().trim().max(80).regex(/^[^\p{Cc}\p{Cf}]*$/u);
export const brochureStyle = z.object({
  name,
  colour,
  priceColour: colour.optional(),
  textColour: colour.optional(),
  logo: z.string().max(192 * 1024).regex(/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/u).nullable(),
}).strict();
export type BrochureStyle = z.infer<typeof brochureStyle>;
export const brochureStyleUpdate = z.object({ revision: z.number().int().nonnegative(), style: brochureStyle }).strict();

export async function workspaceBrochureStyle(env: Env, agencyId: string) {
  const row = await env.DB.withSession('first-primary').prepare(`
    SELECT saved.revision,saved.style_json,org.name,
      json_extract(brand.specification_json,'$.agencyName') AS agency_name,
      json_extract(brand.specification_json,'$.colours.primary') AS primary_colour
    FROM organisations org
    LEFT JOIN crm_brochure_styles saved ON saved.agency_id=org.id
    LEFT JOIN estate_brand_versions brand ON brand.organisation_id=org.id AND brand.status='active'
    WHERE org.id=? AND org.deleted_at IS NULL
  `).bind(agencyId).first<{
    revision: number | null; style_json: string | null; name: string; agency_name: string | null; primary_colour: string | null;
  }>();
  if (row?.style_json) return { revision: row.revision!, style: brochureStyle.parse(JSON.parse(row.style_json)) };
  return {
    revision: 0,
    style: {
      name: (row?.agency_name || row?.name || '').slice(0, 80),
      colour: colour.safeParse(row?.primary_colour).data ?? '#295442',
      logo: null,
    },
  };
}

export interface BrochureFonts {
  regular: Uint8Array;
  semibold: Uint8Array;
}

export async function loadBrochureFonts(env: Env, agencyId: string): Promise<BrochureFonts> {
  const prefix = `crm-brochure-fonts/${encodeURIComponent(agencyId)}`;
  // Licensed fonts stay in the private bucket. The bundled defaults use the OFL.
  async function licensedFont(name: string) {
    const file = await env.FILES.get(`${prefix}/${name}.otf`).catch(() => null);
    if (!file || file.size === 0 || file.size > 1024 * 1024) return undefined;
    return file.arrayBuffer().then(bytes => new Uint8Array(bytes)).catch(() => undefined);
  }
  async function bundledFont(name: string) {
    const response = await env.ASSETS.fetch(new Request(new URL(`/crm-brochure-fonts/SourceSans3-${name}.ttf`, env.APP_ORIGIN)));
    if (!response.ok) throw new Error('Bundled brochure font unavailable');
    return new Uint8Array(await response.arrayBuffer());
  }
  const [regular, semibold] = typeof env.FILES.get === 'function'
    ? await Promise.all([licensedFont('regular'), licensedFont('semibold')]) : [undefined, undefined];
  if (regular) return { regular, semibold: semibold ?? regular };
  const [defaultRegular, defaultSemibold] = await Promise.all([bundledFont('Regular'), bundledFont('Semibold')]);
  return { regular: defaultRegular, semibold: defaultSemibold };
}

export async function embedBrochureLogo(pdf: PDFDocument, logo: string) {
  const [mediaType, data] = logo.split(',');
  const bytes = Uint8Array.from(atob(data!), character => character.charCodeAt(0));
  if (mediaType === 'data:image/png;base64') {
    const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 24 || !pngSignature.every((value, index) => bytes[index] === value)) throw new Error('Invalid PNG logo');
    const header = new DataView(bytes.buffer);
    const width = header.getUint32(16), height = header.getUint32(20);
    if (!width || !height || width * height > 1_500_000) throw new Error('PNG logo is too large');
    return pdf.embedPng(bytes);
  }
  return pdf.embedJpg(bytes);
}

export async function validateBrochureLogo(logo: string) {
  try {
    const pdf = await PDFDocument.create();
    const image = await embedBrochureLogo(pdf, logo);
    return image.width > 0 && image.height > 0 && image.width * image.height <= 1_500_000;
  } catch {
    return false;
  }
}
