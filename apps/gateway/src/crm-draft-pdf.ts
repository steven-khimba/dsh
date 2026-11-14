import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, PageSizes, StandardFonts, clip, endPath, popGraphicsState, pushGraphicsState, rectangle, rgb } from 'pdf-lib';
import type { PDFFont, PDFImage, RGB } from 'pdf-lib';
import { z } from 'zod';
import { fetchCataloguePhoto } from './crm-catalogue-photo.js';

import { embedBrochureLogo } from './crm-brochure-style.js';
import type { BrochureFonts, BrochureStyle } from './crm-brochure-style.js';
import { parseBrochureCopy } from './crm-brochure-copy.js';
import type { BrochureCopy } from './crm-brochure-copy.js';
import type { BrochureArtwork } from './crm-brochure-artwork.js';

export const draftProperty = z.object({
  id: z.string(),
  title: z.string(),
  address: z.string(),
  category: z.enum(['residential', 'commercial', 'agricultural_land', 'development']).optional(),
  marketingType: z.enum(['sale', 'letting']).nullish(),
  priceDisplay: z.string().nullish(),
  bedrooms: z.number().nullish(),
  bathrooms: z.number().nullish(),
  buildingAreaSquareMetres: z.number().nullish(),
  landAreaSquareMetres: z.number().nullish(),
  description: z.string().nullish(),
  editor: z.object({
    description: z.string().nullable(),
    priceOverridden: z.boolean().optional(),
    saleMethod: z.enum(['private_treaty', 'auction_external', 'tender_external', 'not_applicable']).nullish(),
    address: z.object({ postalCode: z.string().nullish() }).optional(),
  }).optional(),
  sourceMedia: z.array(z.object({
    kind: z.enum(['photo', 'link']),
    url: z.string(),
    includeInBrochure: z.boolean().optional(),
    brochureEligible: z.boolean().optional(),
    roomLabel: z.string().optional(),
  })).max(24).default([]),
});

interface GalleryPhoto {
  image: PDFImage;
  url: string;
  label?: string;
}

const maxPhotoBytes = 4 * 1024 * 1024;
const maxTotalPhotoBytes = 20 * 1024 * 1024;

async function embedPhotos(pdf: PDFDocument, property: z.infer<typeof draftProperty>, signal: AbortSignal) {
  const selected = property.sourceMedia.filter(photo => photo.kind === 'photo' && photo.includeInBrochure && photo.brochureEligible !== false);
  const images: GalleryPhoto[] = [];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  let remaining = maxTotalPhotoBytes;
  for (let offset = 0; offset < selected.length && remaining > 0 && !deadline.aborted; offset += 4) {
    const batch = await Promise.allSettled(selected.slice(offset, offset + 4).map(async photo => ({
      url: photo.url, label: photo.roomLabel,
      ...await fetchCataloguePhoto(photo.url, Math.min(remaining, maxPhotoBytes), (input, init) => fetch(input, {
        ...init, signal: AbortSignal.any([deadline, init?.signal ?? deadline]),
      })),
    })));
    for (const result of batch) {
      if (result.status === 'rejected' || result.value.bytes.length > remaining) continue;
      const { bytes, contentType, url, label } = result.value;
      try {
        if (contentType === 'image/png') {
          // Keep decoded PNG allocations bounded as well as the download size.
          if (bytes.length < 24) continue;
          const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          if (header.getUint32(16) * header.getUint32(20) > 4_000_000) continue;
        }
        const image = contentType === 'image/png' ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
        await image.embed();
        images.push({ image, url, label });
        remaining -= bytes.length;
      } catch { /* Unreadable photos are counted in the draft. */ }
    }
  }
  return { images, omitted: selected.length - images.length };
}

const characterSets = new WeakMap<PDFFont, Set<number>>();
function wrap(text: string, font: PDFFont, size: number, width: number) {
  let supported = characterSets.get(font);
  if (!supported) {
    supported = new Set(font.getCharacterSet());
    characterSets.set(font, supported);
  }
  const characterSet = supported;
  const printable = [...text.normalize('NFC').replace(/[^\S\n]+/gu, ' ')].map(character =>
    character === '\n' || characterSet.has(character.codePointAt(0)!) ? character : '?').join('');
  return printable.split('\n').flatMap(paragraph => {
    const lines: string[] = [];
    let line = '';
    for (const word of paragraph.trim().split(/ +/u)) {
      const next = line ? line + ' ' + word : word;
      if (font.widthOfTextAtSize(next, size) <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const part of word.match(/[^/]+\/?|\//gu) ?? []) {
        if (line && font.widthOfTextAtSize(line + part, size) > width) {
          lines.push(line);
          line = '';
        }
        for (const character of part) {
          if (line && font.widthOfTextAtSize(line + character, size) > width) {
            lines.push(line);
            line = '';
          }
          line += character;
        }
      }
    }
    return [...lines, line];
  });
}

const categories = {
  residential: 'Residential', commercial: 'Commercial',
  agricultural_land: 'Agricultural', development: 'Development',
};
const saleMethods = {
  private_treaty: 'Private Treaty', auction_external: 'Auction',
  tender_external: 'Tender', not_applicable: '',
};

const [width, height] = PageSizes.A4;
const margin = 42;
const contentWidth = width - 2 * margin;
const contentTop = 173;
const contentBottom = 794;
const gutter = 10;

type CopySection = BrochureCopy['sections'][number];

export async function renderDraftPdf(
  property: z.infer<typeof draftProperty>, style: BrochureStyle, signal: AbortSignal, artwork?: BrochureArtwork, fonts?: BrochureFonts,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  // Preview access checks regenerate drafts. Stable document metadata keeps
  // identical source revisions byte-identical across those renders.
  const stableDate = new Date(0);
  pdf.setCreationDate(stableDate);
  pdf.setModificationDate(stableDate);
  pdf.setTitle(property.title);
  if (style.name) pdf.setAuthor(style.name);
  async function typefaces() {
    if (fonts) {
      pdf.registerFontkit(fontkit);
      try {
        const regular = await pdf.embedFont(fonts.regular, { subset: true });
        const semibold = fonts.regular === fonts.semibold ? regular : await pdf.embedFont(fonts.semibold, { subset: true });
        return [regular, semibold] as const;
      } catch {
        console.warn('Unable to embed brochure typefaces');
      }
    }
    return [await pdf.embedFont(StandardFonts.Helvetica), await pdf.embedFont(StandardFonts.HelveticaBold)] as const;
  }
  const [body, bold] = await typefaces();
  const logo = style.logo ? await embedBrochureLogo(pdf, style.logo) : null;
  const { images, omitted } = await embedPhotos(pdf, property, signal);
  const copy = parseBrochureCopy(property.editor?.description ?? property.description ?? '');
  const category = property.category ? categories[property.category] : 'Property';
  const categoryHeading = property.marketingType === 'letting' ? `${category} Lettings` : category;
  function fromHex(hex: string) {
    return rgb(...([1, 3, 5].map(start => Number.parseInt(hex.slice(start, start + 2), 16) / 255) as [number, number, number]));
  }
  const ink = fromHex(style.textColour ?? '#363b38');
  const muted = style.textColour ? ink : fromHex('#525e59');
  const rule = rgb(0.72, 0.78, 0.74);
  const white = rgb(1, 1, 1);
  const accent = fromHex(style.colour);
  const linear = (value: number) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  const luminance = 0.2126 * linear(accent.red) + 0.7152 * linear(accent.green) + 0.0722 * linear(accent.blue);
  const onAccent = luminance > 0.179 ? rgb(0, 0, 0) : white;
  const accentInk = luminance > 0.14 ? ink : accent;
  let page = pdf.addPage(PageSizes.A4);
  let top = contentTop;
  let runningHeading = categoryHeading;

  function block(x: number, y: number, w: number, h: number, color: RGB) {
    page.drawRectangle({ x, y: height - y - h, width: w, height: h, color });
  }

  function line(text: string, x: number, y: number, size: number, font = body, color = ink) {
    if (text) page.drawText(text, { x, y: height - y - size, size, font, color });
  }

  function lines(values: string[], x: number, y: number, size: number, leading: number, font = body, color = ink) {
    values.forEach((value, index) => line(value, x, y + index * leading, size, font, color));
  }

  function masthead(heading: string, cover = false) {
    block(10, 10, width - 20, 137, accent);
    const inset = cover ? 30 : margin;
    const logoWidth = cover ? 153 : 106;
    const textWidth = width - 2 * inset - logoWidth - 24;
    const headingSize = cover ? 33 : 27;
    const titleLines = wrap(heading, body, headingSize, textWidth).slice(0, 2);
    lines(titleLines, inset, 78 - titleLines.length * 16, headingSize, 34, body, onAccent);
    if (logo) {
      const dimensions = logo.scaleToFit(logoWidth, cover ? 96 : 67);
      page.drawImage(logo, {
        ...dimensions, x: width - 48 - dimensions.width, y: height - 88 - dimensions.height / 2,
      });
    } else if (style.name) {
      const name = wrap(style.name, bold, 13, logoWidth).slice(0, 3);
      name.forEach((value, index) => line(value, width - inset - bold.widthOfTextAtSize(value, 13),
        78 - 8 * name.length + index * 16, 13, bold, onAccent));
    }
  }

  function newPage(heading: string) {
    page = pdf.addPage(PageSizes.A4);
    runningHeading = heading;
    top = contentTop;
    masthead(heading);
  }

  function reserve(points: number) {
    if (top + points > contentBottom && top > contentTop) newPage(runningHeading);
  }

  function textBlock(values: string[], options: { x: number; size: number; leading: number; font?: PDFFont; colour?: RGB }) {
    for (const value of values) {
      reserve(options.leading);
      line(value, options.x, top, options.size, options.font, options.colour);
      top += options.leading;
    }
  }

  function heading(value: string) {
    const wrapped = wrap(value, bold, 13, contentWidth);
    reserve(wrapped.length * 17 + 24);
    textBlock(wrapped, { x: margin, size: 13, leading: 17, font: bold, colour: accentInk });
    top += 5;
  }

  function section(value: CopySection) {
    heading(value.heading);
    for (const paragraph of value.lines) {
      textBlock(wrap(paragraph, body, 11, contentWidth), { x: margin, size: 11, leading: 15 });
      top += 4;
    }
    top += 10;
  }

  function picture(photo: PDFImage, x: number, y: number, w: number, h: number, contain = false) {
    if (contain) {
      const dimensions = photo.scaleToFit(w, h);
      page.drawImage(photo, { ...dimensions, x: x + (w - dimensions.width) / 2, y: height - y - (h + dimensions.height) / 2 });
      return;
    }
    const scale = Math.max(w / photo.width, h / photo.height);
    const dimensions = photo.scale(scale);
    const bottom = height - y - h;
    page.pushOperators(pushGraphicsState(), rectangle(x, bottom, w, h), clip(), endPath());
    page.drawImage(photo, { ...dimensions, x: x + (w - dimensions.width) / 2, y: bottom + (h - dimensions.height) / 2 });
    page.pushOperators(popGraphicsState());
  }

  function photoPanel(photo: GalleryPhoto, x: number, y: number, w: number, h: number, contain = false) {
    const caption = photo.label ? wrap(photo.label, body, 9, w - 14) : [];
    const captionHeight = caption.length ? caption.length * 11 + 9 : 0;
    picture(photo.image, x, y, w, h - captionHeight, contain);
    if (caption.length) {
      const labelTop = y + h - captionHeight;
      block(x, labelTop, w, captionHeight, rgb(0.95, 0.97, 0.96));
      lines(caption, x + 7, labelTop + 3, 9, 11, body, muted);
    }
  }

  function spread(photos: GalleryPhoto[], label: string) {
    newPage(label);
    const h = contentBottom - contentTop - 12;
    const half = (contentWidth - gutter) / 2;
    if (photos.length === 1) {
      const photo = photos[0]!;
      const panelHeight = Math.min(h, Math.max(130, contentWidth * photo.image.height / photo.image.width + (photo.label ? 38 : 0)));
      photoPanel(photo, margin, contentTop, contentWidth, panelHeight, true);
    } else if (photos.length === 2 && photos.every(photo => photo.image.width >= photo.image.height)) {
      const rowHeight = (h - gutter) / 2;
      photos.forEach((photo, index) => photoPanel(photo, margin, contentTop + index * (rowHeight + gutter), contentWidth, rowHeight));
    } else if (photos.length === 2) {
      photos.forEach((photo, index) => photoPanel(photo, margin + index * (half + gutter), contentTop, half, 380));
    } else if (photos.length === 3) {
      const first = photos[0]!, second = photos[1]!, third = photos[2]!;
      const pairHeight = 226;
      photoPanel(first, margin, contentTop, half, pairHeight);
      photoPanel(second, margin + half + gutter, contentTop, half, pairHeight);
      photoPanel(third, margin, contentTop + pairHeight + gutter, contentWidth, h - pairHeight - gutter);
    } else {
      const cell = (contentWidth - 2 * gutter) / 3;
      const wideFirst = photos[0]!.image.width >= photos[0]!.image.height;
      const narrow = wideFirst ? photos.slice(1) : photos.slice(0, 3);
      const wide = photos[wideFirst ? 0 : 3]!;
      const narrowHeight = 270;
      const wideHeight = h - narrowHeight - gutter;
      const narrowTop = wideFirst ? contentTop + wideHeight + gutter : contentTop;
      const wideTop = wideFirst ? contentTop : contentTop + narrowHeight + gutter;
      narrow.forEach((photo, index) => photoPanel(photo, margin + index * (cell + gutter), narrowTop, cell, narrowHeight));
      photoPanel(wide, margin, wideTop, contentWidth, wideHeight);
    }
    top = contentTop + h;
  }

  function gallery(photos: GalleryPhoto[], label: string) {
    for (let index = 0; index < photos.length;) {
      const remaining = photos.length - index;
      const isPortrait = (photo: GalleryPhoto) => photo.image.height > photo.image.width;
      const next = photos.slice(index, index + 4).map(isPortrait);
      const four = next.length === 4 && next.filter(Boolean).length === 3 && (!next[0] || !next[3]);
      const count = four ? 4 : remaining === 3 || (remaining > 3 && next[0] && next[1] && !next[2]) ? 3 : 2;
      spread(photos.slice(index, index + count), label);
      index += count;
    }
  }

  async function supplementalImage(bytes: Uint8Array | undefined) {
    if (!bytes) return null;
    try { return await pdf.embedJpg(bytes); } catch { return null; }
  }

  const [cover, ...otherPhotos] = images;
  const sectionFor = (photo: GalleryPhoto) => artwork?.photos.get(photo.url) ??
    (photo.label && /\b(?:garden|patio|deck|terrace)\b/iu.test(photo.label) ? 'Garden' : null);
  const defaultPhotoSection = copy.accommodation.length ? 'Accommodation' : 'Property';
  const propertyPhotos = otherPhotos.filter(photo => (sectionFor(photo) ?? defaultPhotoSection) === 'Property');
  const rooms = otherPhotos.filter(photo => (sectionFor(photo) ?? defaultPhotoSection) === 'Accommodation');
  const gardens = otherPhotos.filter(photo => sectionFor(photo) === 'Garden');

  masthead(categoryHeading, true);
  if (cover) {
    const heroHeight = 331;
    const replacement = artwork?.cover?.url === cover.url ? await supplementalImage(artwork.cover.bytes) : null;
    photoPanel(replacement ? { ...cover, image: replacement } : cover, 11, 169, width - 22, heroHeight);
    if (/^[A-G][1-3]?$/iu.test(copy.ber) && !cover.label) {
      const badge = `BER  ${copy.ber.toUpperCase()}`;
      const badgeWidth = bold.widthOfTextAtSize(badge, 10) + 16;
      const badgeX = width - 35 - badgeWidth;
      block(badgeX, 461, badgeWidth, 20, accent);
      line(badge, badgeX + 8, 465, 10, bold, onAccent);
    }
    top = 169 + heroHeight + 7;
  }

  const [first, ...rest] = property.title.split(',');
  const subtitle = rest.length ? rest.join(',').trim()
    : property.address !== property.title ? property.address.replace(`${property.title}, `, '') : '';
  const price = property.priceDisplay ?? (property.editor?.priceOverridden ? '' : copy.terms.price);
  const priceLabel = copy.terms.priceLabel || (property.marketingType === 'letting' ? 'Rent' : 'Guide price');
  const method = property.editor?.saleMethod ? saleMethods[property.editor.saleMethod] : copy.terms.saleMethod;
  const facts = [
    property.bedrooms != null ? `${property.bedrooms} bed${property.bedrooms === 1 ? '' : 's'}` : '',
    property.bathrooms != null ? `${property.bathrooms} bath${property.bathrooms === 1 ? '' : 's'}` : '',
    property.buildingAreaSquareMetres ? `${Math.round(property.buildingAreaSquareMetres).toLocaleString('en-IE')} m²` : '',
    property.landAreaSquareMetres ? (property.landAreaSquareMetres >= 404.7
      ? `${(property.landAreaSquareMetres / 4046.8564224).toLocaleString('en-IE', { maximumFractionDigits: 2 })} acres`
      : `${Math.round(property.landAreaSquareMetres).toLocaleString('en-IE')} m² site`) : '',
    copy.ber ? `BER ${copy.ber}` : '',
  ].filter(Boolean);
  const sidebarWidth = 153;
  const coverInset = 49;
  const sidebarX = width - 37 - sidebarWidth;
  const coverWidth = width - margin - coverInset;
  const coverColumn = price || facts.length || method ? sidebarX - coverInset - 9 : coverWidth;
  const sidebarColour = fromHex(style.priceColour ?? '#006385');
  let sidebarTop = top;
  const overflowTerms: string[] = [];

  function sidebar(label: string, values: string[], background: RGB, foreground: RGB, size: number, labelSize = 12) {
    if (!values.length) return;
    const wrapped = values.flatMap(value => wrap(value, bold, size, sidebarWidth - 20));
    const textTop = labelSize + 16;
    const h = textTop + 12 + wrapped.length * (size + 4);
    if (sidebarTop + h > contentBottom) {
      overflowTerms.push(`${label}  ${values.join(' · ')}`);
      return;
    }
    block(sidebarX, sidebarTop, sidebarWidth, h, background);
    line(label, sidebarX + 10, sidebarTop + 8, labelSize, body, foreground);
    lines(wrapped, sidebarX + 10, sidebarTop + textTop, size, size + 4, bold, foreground);
    sidebarTop += h + 2;
  }

  sidebar('At a glance', facts, accent, onAccent, 14);
  sidebar(priceLabel, price ? [price] : [], sidebarColour, white, 28, 17);
  sidebar('Sale method', method ? [method] : [], accent, onAccent, 15);
  const title = first?.trim() || property.title;
  const titleSize = wrap(title, bold, 27, coverColumn).length > 2 ? 21 : 27;
  textBlock(wrap(title, bold, titleSize, coverColumn), { x: coverInset, size: titleSize, leading: titleSize + 3, font: bold });
  if (subtitle) {
    const size = wrap(subtitle, body, 20.5, coverColumn).length > 1 ? 18 : 20.5;
    textBlock(wrap(subtitle, body, size, coverColumn), { x: coverInset, size, leading: size + 2, colour: muted });
  }
  for (const term of overflowTerms) {
    top += 5;
    textBlock(wrap(term, bold, 11, coverColumn), { x: margin, size: 11, leading: 15, font: bold, colour: accentInk });
  }
  top += 7;
  let highlightsShown = 0;
  function coverHighlights(size: number) {
    let y = top;
    const leading = size + 1.4;
    return copy.highlights.map(highlight => {
      const wrapped = wrap(highlight, body, size, (y < sidebarTop ? coverColumn : coverWidth) - 8);
      const row = { wrapped, y, bottom: y + wrapped.length * leading + 0.8, leading, size };
      y = row.bottom;
      return row;
    });
  }
  const coverBottom = 809;
  let coverRows = coverHighlights(10.5);
  for (const size of [10, 9.5, 9]) {
    if ((coverRows.at(-1)?.bottom ?? 0) <= coverBottom) break;
    coverRows = coverHighlights(size);
  }
  for (const row of coverRows) {
    if (row.bottom > coverBottom) break;
    line('•', coverInset, row.y, row.size, body, accentInk);
    lines(row.wrapped, coverInset + 8, row.y, row.size, row.leading);
    top = row.bottom;
    highlightsShown++;
  }
  if (highlightsShown < copy.highlights.length) {
    newPage('Property');
    heading(highlightsShown ? 'At a glance continued' : 'At a glance');
    for (const value of copy.highlights.slice(highlightsShown)) {
      textBlock(wrap(`•  ${value}`, body, 11, contentWidth), { x: margin, size: 11, leading: 15 });
      top += 6;
    }
  }
  gallery(propertyPhotos, 'Property');

  if (copy.accommodation.length) {
    newPage('Accommodation');
    const [entrance, ...roomGallery] = rooms;
    if (entrance) {
      photoPanel(entrance, margin, top, contentWidth, 285);
      top += 301;
    }
    const column1 = 100, column2 = 99;
    const hasDimensions = copy.accommodation.some(row => row.dimensions);
    const detailsX = margin + column1 + (hasDimensions ? column2 : 0);
    for (const [index, room] of copy.accommodation.entries()) {
      if (index === 0 && !room.dimensions && room.description) {
        const name = wrap(room.name, bold, 11.5, contentWidth);
        const details = wrap(room.description, body, 11.5, contentWidth);
        reserve(name.length * 14 + 14);
        textBlock(name, { x: margin, size: 11.5, leading: 14, font: bold, colour: accentInk });
        textBlock(details, { x: margin, size: 11.5, leading: 14 });
        top += 7;
        continue;
      }
      const name = wrap(room.name, bold, 11.5, column1 - 10);
      const dimensions = room.dimensions ? wrap(room.dimensions, bold, 11, column2 - 10) : [];
      const details = room.description ? wrap(room.description, body, 11.5, width - margin - detailsX) : [];
      const total = Math.max(name.length, dimensions.length, details.length);
      const leading = 15;
      const padding = 8;
      reserve(Math.min(total * leading + padding, contentBottom - contentTop));
      let offset = 0;
      while (offset < total) {
        const count = Math.min(total - offset, Math.floor((contentBottom - top - padding) / leading));
        block(margin, top, contentWidth, 0.65, rule);
        lines(name.slice(offset, offset + count), margin, top + 4, 11.5, leading, bold);
        lines(dimensions.slice(offset, offset + count), margin + column1, top + 4, 11, leading, bold, accentInk);
        lines(details.slice(offset, offset + count), detailsX, top + 4, 11.5, leading);
        top += count * leading + padding;
        offset += count;
        if (offset < total) newPage('Accommodation');
      }
    }
    gallery(roomGallery, 'Accommodation');
  } else {
    gallery(rooms, 'Accommodation');
  }

  const floorPlan = await supplementalImage(artwork?.floorPlan);
  if (floorPlan) {
    newPage('Floor Plans');
    picture(floorPlan, margin, contentTop, contentWidth, contentBottom - contentTop, true);
    top = contentBottom;
  }

  const isDirections = (value: CopySection) => /^(?:directions|viewing|contact information)$/iu.test(value.heading);
  const isGarden = (value: CopySection) => /^(?:garden|additional information|items included in sale|services)$/iu.test(value.heading);
  const gardenCopy = copy.sections.filter(isGarden);
  const generalCopy = copy.sections.filter(value => !isDirections(value) && !isGarden(value));
  if (generalCopy.length) {
    newPage('Property');
    generalCopy.forEach(section);
  }
  if (gardenCopy.length) {
    const [garden, ...galleryPhotos] = gardens;
    newPage(gardenCopy.some(value => /^garden$/iu.test(value.heading)) ? 'Garden' : 'Property Details');
    if (garden) {
      photoPanel(garden, margin, top, contentWidth, 315);
      top += 331;
    }
    const gardenNotes = gardenCopy.filter(value => /^garden$/iu.test(value.heading));
    gardenNotes.forEach(section);
    const otherNotes = gardenCopy.filter(value => !gardenNotes.includes(value));
    const notesWidth = (contentWidth - 24) / 2;
    const notes = otherNotes.map(note => ({
      title: wrap(note.heading, bold, 11, notesWidth),
      body: note.lines.map(value => wrap(value, body, 10, notesWidth)),
    }));
    const heights = notes.map(note => note.title.length * 15 + 5 +
      note.body.reduce((points, paragraph) => points + paragraph.length * 13 + 2, 0) + 12);
    if (otherNotes.length >= 2 && top + Math.max(heights[0]!, heights.slice(1).reduce((sum, h) => sum + h, 0)) <= contentBottom) {
      const notesTop = top;
      notes.forEach((note, index) => {
        const x = margin + (index ? notesWidth + 24 : 0);
        let y = notesTop + (index ? heights.slice(1, index).reduce((sum, h) => sum + h, 0) : 0);
        lines(note.title, x, y, 11, 15, bold, accentInk);
        y += note.title.length * 15 + 5;
        note.body.forEach(paragraph => {
          lines(paragraph, x, y, 10, 13);
          y += paragraph.length * 13 + 2;
        });
      });
      top += Math.max(heights[0]!, heights.slice(1).reduce((sum, h) => sum + h, 0));
    } else {
      otherNotes.forEach(section);
    }
    gallery(galleryPhotos, 'Garden');
  } else {
    gallery(gardens, 'Garden');
  }

  const directions = copy.sections.filter(isDirections);
  const map = await supplementalImage(artwork?.map);
  const eircode = property.editor?.address?.postalCode || copy.eircode;
  if (map || eircode || directions.length) {
    if (!map && runningHeading === 'Property Details' && contentBottom - top >= 200) {
      top += 18;
    } else {
      newPage('Directions');
    }
    if (map) {
      const mapHeight = Math.min(326, contentWidth * map.height / map.width);
      picture(map, margin, top, contentWidth, mapHeight, true);
      top += mapHeight + 18;
    }
    const viewing = directions.find(value => /^viewing$/iu.test(value.heading));
    const details = [
      { label: 'Directions', value: eircode || '' },
      { label: 'BER', value: copy.ber },
      { label: 'Viewing', value: viewing?.lines.join(' ') ?? '' },
    ].filter(value => value.value);
    if (details.length) {
      const column = contentWidth / details.length;
      let maxLines = 0;
      const items = details.map(({ label, value }) => {
        const wrapped = wrap(value, body, 11, column - 14);
        maxLines = Math.max(maxLines, wrapped.length);
        return { label, wrapped };
      });
      if (maxLines <= 5) {
        items.forEach(({ label, wrapped }, index) => {
          const x = margin + index * column;
          line(label, x, top, 12, bold, accentInk);
          lines(wrapped, x, top + 19, 11, 15);
        });
        top += 19 + maxLines * 15 + 18;
      } else {
        details.forEach(({ label, value }) => section({ heading: label, lines: [value] }));
      }
    }
    const contact = directions.find(value => /^contact information$/iu.test(value.heading));
    directions.filter(value => value !== viewing && value !== contact).forEach(section);
    if (contact && logo) {
      const contactX = margin + 134;
      const wrapped = contact.lines.flatMap(value => wrap(value, body, 11, width - contactX - margin));
      const contactHeight = Math.max(76, 31 + wrapped.length * 15);
      if (contactHeight <= contentBottom - top) {
        block(margin, top, contentWidth, 0.65, rule);
        block(margin, top + 12, 108, 63, accent);
        picture(logo, margin, top + 12, 108, 63, true);
        line(contact.heading, contactX, top + 12, 12, bold, accentInk);
        lines(wrapped, contactX, top + 31, 11, 15);
        top += contactHeight + 12;
      } else {
        section(contact);
      }
    } else if (contact) {
      section(contact);
    }
  }
  const sheets = pdf.getPages();
  sheets.forEach((sheet, index) => {
    page = sheet;
    const footerTop = index === 0 ? 815 : 805;
    block(margin, footerTop, contentWidth, 0.5, rule);
    const notice = omitted && index === sheets.length - 1
      ? `Internal review draft · ${omitted} selected photo${omitted === 1 ? '' : 's'} unavailable`
      : 'Draft brochure for internal review';
    line(notice, margin, footerTop + 7, 8, body, muted);
    const number = String(index + 1);
    line(number, (width - body.widthOfTextAtSize(number, 8)) / 2, footerTop + 7, 8, body, muted);
    if (style.name) {
      const name = wrap(style.name, body, 8, 150)[0]!;
      line(name, width - margin - body.widthOfTextAtSize(name, 8), footerTop + 7, 8, body, muted);
    }
  });
  return pdf.save();
}
