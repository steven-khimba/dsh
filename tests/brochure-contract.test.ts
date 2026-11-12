import { deflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { inertPdfBytesValid } from '../apps/gateway/src/brochure-contract.js';

async function generatedPdf(options: { active?: boolean; objectStreams?: boolean; title?: string } = {}) {
  const document = await PDFDocument.create();
  document.addPage([612, 792]);
  if (options.title) document.setTitle(options.title);
  if (options.active) {
    const action = document.context.obj({ S: PDFName.of('JavaScript'), JS: PDFString.of('app.alert(1)') });
    document.catalog.set(PDFName.of('OpenAction'), document.context.register(action));
  }
  return document.save({ useObjectStreams: options.objectStreams ?? false });
}

function classicPdf(objects: string[], extraBeforeXref = ''): Uint8Array {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n')];
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(parts.reduce((total, part) => total + part.length, 0));
    parts.push(Buffer.from(`${index + 1} 0 obj\n${objects[index]}\nendobj\n`));
  }
  parts.push(Buffer.from(extraBeforeXref));
  const xref = parts.reduce((total, part) => total + part.length, 0);
  const entries = offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}`));
  parts.push(Buffer.from(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(parts);
}

function replacePdfText(bytes: Uint8Array, pattern: RegExp, replacement: string): Uint8Array {
  const value = Buffer.from(bytes).toString('latin1');
  if (!pattern.test(value)) throw new Error(`PDF fixture did not contain ${pattern}`);
  return Buffer.from(value.replace(pattern, replacement), 'latin1');
}

describe('brochure PDF inertness contract', () => {
  it('accepts a strict classic renderer PDF while rejecting parsed active names', async () => {
    expect(await inertPdfBytesValid(await generatedPdf())).toBe(true);
    expect(await inertPdfBytesValid(await generatedPdf({ title: 'Harmless /JS text' }))).toBe(true);
    expect(await inertPdfBytesValid(await generatedPdf({ active: true }))).toBe(false);
  });

  it('bounds object streams and fails closed for malformed envelopes and lexical marker ambiguity', async () => {
    const objectStreamPdf = await generatedPdf({ objectStreams: true });
    expect(await inertPdfBytesValid(objectStreamPdf)).toBe(true);
    expect(await inertPdfBytesValid(await generatedPdf({ active: true, objectStreams: true }))).toBe(false);
    expect(await inertPdfBytesValid(replacePdfText(objectStreamPdf, /\/N\s+\d+/u, '/N 10001'))).toBe(false);
    expect(await inertPdfBytesValid(replacePdfText(objectStreamPdf, /\/Size\s+\d+/u, '/Size 10002'))).toBe(false);
    expect(await inertPdfBytesValid(replacePdfText(objectStreamPdf, /\/Index\s*\[[^\]]+\]/u, '/Index [0 10002]'))).toBe(false);
    expect(await inertPdfBytesValid(replacePdfText(objectStreamPdf, /\/W\s*\[[^\]]+\]/u, '/W [0 1 0]'))).toBe(false);
    expect(await inertPdfBytesValid(Buffer.from('%PDF-1.7\n%%EOF\n'))).toBe(false);
    expect(await inertPdfBytesValid(Buffer.from('%PDF-1.7\n1 0 obj << /Type /Obj#53tm >> endobj\nstartxref\n0\n%%EOF\n'))).toBe(false);
    expect(await inertPdfBytesValid(Buffer.from('%PDF-1.7\n1 0 obj << /Type 2 0 R /Length 1 >> stream\nx\nendstream\nendobj\n2 0 obj\n/ObjStm\nendobj\nstartxref\n0\n%%EOF\n'))).toBe(false);
    expect(await inertPdfBytesValid(Buffer.from('%PDF-1.7\n(9 0 obj << /Length 80 >> stream\n)\n2 0 obj << /S /JavaScript /JS (x) >> endobj\nendstream\nstartxref\n0\n%%EOF\n'))).toBe(false);
    const compressedBomb = deflateSync(Buffer.alloc(4 * 1024 * 1024 + 1, 65));
    expect(await inertPdfBytesValid(Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${compressedBomb.length} >>\nstream\n`),
      compressedBomb, Buffer.from('\nendstream\nendobj\nstartxref\n0\n%%EOF\n'),
    ]))).toBe(false);
    const collision = deflateSync(Buffer.from('1 0 << /Type /Catalog >>'));
    expect(await inertPdfBytesValid(Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n9 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${collision.length} >>\nstream\n`),
      collision, Buffer.from('\nendstream\nendobj\nstartxref\n0\n%%EOF\n'),
    ]))).toBe(false);
  });

  it('parses safe indirect lengths but rejects fake stream objects and duplicate definitions', async () => {
    const safe = classicPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
      '<< /Length 5 0 R >>\nstream\n\nendstream',
      '0',
    ]);
    expect(await inertPdfBytesValid(safe)).toBe(true);
    const fakeMarker = classicPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
      '<< /Length 24 >>\nstream\n9 0 obj <<>> stream text\nendstream',
    ]);
    expect(await inertPdfBytesValid(fakeMarker)).toBe(false);
    const duplicate = classicPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    ], '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    expect(await inertPdfBytesValid(duplicate)).toBe(false);
    const incremental = Buffer.concat([safe, Buffer.from('xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Prev 1 >>\nstartxref\n1\n%%EOF\n')]);
    expect(await inertPdfBytesValid(incremental)).toBe(false);
    expect(await inertPdfBytesValid(replacePdfText(safe, /\/Root 1 0 R/u, '/Root 9 0 R'))).toBe(false);
    expect(await inertPdfBytesValid(replacePdfText(safe, /\d{10} 00000 n/u, '9999999999 00000 n'))).toBe(false);
  });

  it('rejects additional action and attachment mechanisms and bounds page-tree traversal', async () => {
    const emptyTransition = await PDFDocument.create();
    const transitionPage = emptyTransition.addPage([612, 792]);
    transitionPage.node.set(PDFName.of('Trans'), emptyTransition.context.obj({}));
    expect(await inertPdfBytesValid(await emptyTransition.save({ useObjectStreams: false }))).toBe(true);
    transitionPage.node.set(PDFName.of('Trans'), emptyTransition.context.obj({ S: PDFName.of('Split') }));
    expect(await inertPdfBytesValid(await emptyTransition.save({ useObjectStreams: false }))).toBe(false);

    const named = await PDFDocument.create();
    const namedPage = named.addPage([612, 792]);
    const action = named.context.register(named.context.obj({ S: PDFName.of('Named'), N: PDFName.of('Print') }));
    const annotation = named.context.register(named.context.obj({
      Type: PDFName.of('Annot'), Subtype: PDFName.of('Link'), Rect: [0, 0, 10, 10], A: action,
    }));
    namedPage.node.set(PDFName.of('Annots'), named.context.obj([annotation]));
    expect(await inertPdfBytesValid(await named.save({ useObjectStreams: false }))).toBe(false);

    const attachment = await PDFDocument.create(); attachment.addPage([612, 792]);
    attachment.catalog.set(PDFName.of('Names'), attachment.context.obj({ EmbeddedFiles: attachment.context.obj({}) }));
    expect(await inertPdfBytesValid(await attachment.save({ useObjectStreams: false }))).toBe(false);

    const cyclic = await PDFDocument.create(); cyclic.addPage([612, 792]);
    const pagesRef = cyclic.catalog.get(PDFName.of('Pages'));
    if (!(pagesRef instanceof PDFRef)) throw new Error('Missing PDF page-tree reference');
    const pages = cyclic.context.lookup(pagesRef, PDFDict);
    pages.set(PDFName.of('Kids'), cyclic.context.obj([pagesRef]));
    expect(await inertPdfBytesValid(await cyclic.save({ useObjectStreams: false }))).toBe(false);
  });
});
