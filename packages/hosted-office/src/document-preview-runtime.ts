import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { createConverter, type RenderedImage } from '@deepseek-ai/libreoffice-kit';
import { SaxesParser } from 'saxes';
import { readBoundedJson, writeJson } from './http.js';

const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_REQUEST_BYTES = 28 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_PAGES = 100;
const MAX_PAGE_TEXT = 16_384;
const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_QUEUED = 4;
const MAX_RECORDS = 256;
const RENDERER_VERSION = 'document-preview-v1';
const runCommand = promisify(execFile);
const previewIdPattern = /^[A-Za-z0-9_-]{16,128}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const supportedTypes = new Map([
  ['application/pdf', '.pdf'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
]);
const activeOfficePart = /(?:^|\/)(?:vbaProject\.bin|activeX\/|customUI\/|embeddings\/)/iu;
const relationshipPart = /(?:^|\/)_[^/]*rels\/[^/]+\.rels$|(?:^|\/)_rels\/\.rels$/iu;

export interface PreviewSubmission {
  previewId: string;
  filename: string;
  contentType: string;
  digest: string;
  bytesBase64: string;
  retry?: boolean;
}

export interface DocumentPreviewPage {
  page: number;
  width: number;
  height: number;
  filename: string;
  bytes: number;
  text?: string;
}

interface PreviewRecord {
  previewId: string;
  filename: string;
  contentType: string;
  digest: string;
  status: 'preparing' | 'ready' | 'failed';
  createdAt: number;
  accessedAt: number;
  directory?: string;
  pages?: DocumentPreviewPage[];
  outputBytes?: number;
  error?: string;
}

export interface PreviewStatus {
  previewId: string;
  filename: string;
  contentType: string;
  rendererVersion: string;
  status: PreviewRecord['status'];
  pageCount?: number;
  pages?: { page: number; width: number; height: number; text?: string }[];
  error?: string;
}

export interface DocumentPreviewRenderInput {
  previewId: string;
  filename: string;
  contentType: string;
  digest: string;
  bytes: Uint8Array;
}

export type DocumentPreviewRender = (input: DocumentPreviewRenderInput, directory: string, signal: AbortSignal) => Promise<DocumentPreviewPage[]>;

export class PreviewRuntimeError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'PreviewRuntimeError';
  }
}

function safeMessage(error: unknown): string {
  if (error instanceof PreviewRuntimeError) return error.message;
  const code = typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code) : 'failed';
  if (code === 'timeout') return 'The document preview took too long to prepare.';
  if (code === 'input-too-large' || code === 'output-too-large') return 'The document exceeds the preview limits.';
  if (code === 'invalid-document' || code === 'unsupported-format') return 'This document cannot be rendered as a preview.';
  return 'The document preview could not be prepared.';
}

function decodeSubmission(value: unknown): { input: DocumentPreviewRenderInput; retry: boolean } {
  const row = value as Partial<PreviewSubmission> | null;
  if (!row || typeof row !== 'object' || !previewIdPattern.test(row.previewId ?? '')
    || typeof row.filename !== 'string' || !row.filename || row.filename.length > 512
    || typeof row.contentType !== 'string' || !supportedTypes.has(row.contentType)
    || typeof row.digest !== 'string' || !digestPattern.test(row.digest)
    || typeof row.bytesBase64 !== 'string' || (row.retry !== undefined && typeof row.retry !== 'boolean')) {
    throw new PreviewRuntimeError(400, 'invalid_request', 'The preview request is invalid.');
  }
  if (extname(row.filename).toLowerCase() !== supportedTypes.get(row.contentType)) {
    throw new PreviewRuntimeError(400, 'invalid_type', 'The filename and content type do not match a supported preview format.');
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(row.bytesBase64)) {
    throw new PreviewRuntimeError(400, 'invalid_bytes', 'The preview source is not valid base64.');
  }
  const bytes = Buffer.from(row.bytesBase64, 'base64');
  if (!bytes.length || bytes.length > MAX_INPUT_BYTES) throw new PreviewRuntimeError(413, 'input_too_large', 'The document exceeds the 20 MB preview limit.');
  if (createHash('sha256').update(bytes).digest('hex') !== row.digest) {
    throw new PreviewRuntimeError(409, 'digest_mismatch', 'The document bytes do not match the requested source version.');
  }
  if (row.contentType === 'application/pdf') {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new PreviewRuntimeError(415, 'invalid_document', 'The source is not a PDF document.');
  } else validateOfficeArchive(bytes, row.contentType);
  const valid = row as PreviewSubmission;
  return { input: { previewId: valid.previewId, filename: valid.filename, contentType: valid.contentType, digest: valid.digest, bytes }, retry: valid.retry === true };
}

interface ZipEntry { name: string; method: number; compressed: number; uncompressed: number; offset: number }

function validateZipExtra(bytes: Uint8Array, start: number, length: number): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = start + length;
  if (end > bytes.length) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
  for (let offset = start; offset < end;) {
    if (offset + 4 > end) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
    const type = view.getUint16(offset, true);
    const size = view.getUint16(offset + 2, true);
    offset += 4;
    if (offset + size > end || type === 0x7075) {
      throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive has an ambiguous path.');
    }
    offset += size;
  }
}

function zipEntries(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset--) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    // A signature inside trailing archive data is only the real end-of-central
    // directory when the record plus its comment ends exactly at EOF.
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength !== bytes.length) continue;
    eocd = offset;
    break;
  }
  if (eocd < 0) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
  const count = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (!count || count > 4_000 || centralOffset >= bytes.length) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
  const decoder = new TextDecoder();
  const result: ZipEntry[] = [];
  let offset = centralOffset;
  let total = 0;
  const names = new Set<string>();
  for (let index = 0; index < count; index++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const uncompressed = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    if (offset + 46 + nameLength + extraLength + commentLength > bytes.length || localOffset >= bytes.length || (flags & 1) !== 0 || ![0, 8].includes(method)) {
      throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
    }
    validateZipExtra(bytes, offset + 46 + nameLength, extraLength);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)).replaceAll('\\', '/');
    const segments = name.endsWith('/') ? name.slice(0, -1).split('/') : name.split('/');
    if (!name || segments.some(segment => !segment || segment === '.' || segment === '..') || name.includes('\0')) {
      throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document contains an unsafe archive path.');
    }
    const identity = name.toLowerCase();
    if (names.has(identity) || localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50
      || view.getUint16(localOffset + 6, true) !== flags || view.getUint16(localOffset + 8, true) !== method) {
      throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is ambiguous.');
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    if (localOffset + 30 + localNameLength > bytes.length || decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)).replaceAll('\\', '/') !== name) {
      throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is ambiguous.');
    }
    validateZipExtra(bytes, localOffset + 30 + localNameLength, view.getUint16(localOffset + 28, true));
    names.add(identity);
    total += uncompressed;
    if (!Number.isSafeInteger(total) || total > 250 * 1024 * 1024) throw new PreviewRuntimeError(413, 'archive_too_large', 'The Office document expands beyond the preview limit.');
    result.push({ name, method, compressed, uncompressed, offset: localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return result;
}

function zipEntryBytes(archive: Uint8Array, entry: ZipEntry): Uint8Array {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  if (entry.offset + 30 > archive.length || view.getUint32(entry.offset, true) !== 0x04034b50) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
  const nameLength = view.getUint16(entry.offset + 26, true);
  const extraLength = view.getUint16(entry.offset + 28, true);
  const start = entry.offset + 30 + nameLength + extraLength;
  if (start + entry.compressed > archive.length) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is invalid.');
  const compressed = archive.subarray(start, start + entry.compressed);
  const content = entry.method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.min(entry.uncompressed + 1, 4 * 1024 * 1024) });
  if (content.length !== entry.uncompressed) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office document archive is corrupt.');
  return content;
}

function validateOfficeArchive(bytes: Uint8Array, contentType?: string): void {
  const entries = zipEntries(bytes);
  const requiredPart = contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ? 'word/document.xml'
    : contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ? 'xl/workbook.xml'
      : contentType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ? 'ppt/presentation.xml' : undefined;
  if (!entries.some(entry => entry.name === '[Content_Types].xml') || entries.some(entry => activeOfficePart.test(entry.name))) {
    throw new PreviewRuntimeError(415, 'unsafe_document', 'Active or embedded Office content cannot be previewed.');
  }
  if (requiredPart && !entries.some(entry => entry.name === requiredPart)) throw new PreviewRuntimeError(415, 'invalid_document', 'The Office package does not match its declared document type.');
  const relationships = entries.filter(entry => relationshipPart.test(entry.name));
  if (relationships.reduce((sum, entry) => sum + entry.uncompressed, 0) > 4 * 1024 * 1024) {
    throw new PreviewRuntimeError(415, 'unsafe_document', 'The Office document relationship metadata is too large.');
  }
  for (const entry of relationships) {
    try {
      const xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(zipEntryBytes(bytes, entry));
      const parser = new SaxesParser();
      parser.on('doctype', () => { throw new Error('Document types are not allowed'); });
      parser.on('opentag', tag => {
        if (tag.name.split(':').pop()?.toLowerCase() !== 'relationship') return;
        const attributes = new Map(Object.entries(tag.attributes).map(([key, value]) => [key.toLowerCase(), value]));
        const external = attributes.get('targetmode')?.toLowerCase() === 'external';
        const hyperlink = /\/hyperlink$/iu.test(attributes.get('type') ?? '');
        const targetScheme = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test((attributes.get('target') ?? '').trim());
        if ((external || targetScheme) && !hyperlink) throw new Error('External content is not allowed');
      });
      parser.write(xml).close();
    } catch {
      throw new PreviewRuntimeError(415, 'unsafe_document', 'Office documents with unsafe relationship metadata cannot be previewed.');
    }
  }
}

async function extractReadingText(pdf: string, pageCount: number, signal: AbortSignal): Promise<string[]> {
  try {
    const { stdout } = await runCommand('pdftotext', ['-q', '-enc', 'UTF-8', '-l', String(pageCount), pdf, '-'], {
      encoding: 'utf8', signal, timeout: 8_000, maxBuffer: 512 * 1024,
    });
    const pages = stdout.split('\f');
    if (pages.at(-1) === '') pages.pop();
    if (pages.length !== pageCount) return [];
    return pages.map(page => {
      const text = page.trim();
      const notice = '\nDownload the original for the rest of this page.';
      return text.length <= MAX_PAGE_TEXT ? text : text.slice(0, MAX_PAGE_TEXT - notice.length) + notice;
    });
  } catch {
    signal.throwIfAborted();
    // Scans and documents without a usable text layer still have page images.
    return [];
  }
}

async function defaultRender(input: DocumentPreviewRenderInput, directory: string, signal: AbortSignal): Promise<DocumentPreviewPage[]> {
  const suffix = supportedTypes.get(input.contentType)!;
  const source = join(directory, `source${suffix}`);
  const pdf = join(directory, 'source.pdf');
  const pagesDirectory = join(directory, 'pages');
  await writeFile(source, input.bytes, { flag: 'wx', mode: 0o600 });
  const converter = await createConverter({ timeoutMs: 120_000, maxInputBytes: MAX_INPUT_BYTES, maxOutputBytes: MAX_OUTPUT_BYTES,
    maxArchiveEntries: 4_000, maxUncompressedBytes: 250 * 1024 * 1024 });
  try {
    const renderSource = suffix === '.pdf' ? source : pdf;
    if (suffix !== '.pdf') {
      const converted = await converter.render({ inputPath: source, outputPath: pdf }, signal);
      if ((converted.pageCount ?? 0) > MAX_PAGES) throw new PreviewRuntimeError(413, 'too_many_pages', `The document exceeds the ${MAX_PAGES}-page preview limit.`);
    }
    const rendered = await converter.renderImages({ inputPath: renderSource, outputDir: pagesDirectory, pages: 'all', dpi: 120,
      maxPages: MAX_PAGES, maxPixels: 10_000_000, maxDimension: 1_600 }, signal);
    if (!rendered.images.length || rendered.images.length > MAX_PAGES) throw new PreviewRuntimeError(413, 'too_many_pages', `The document exceeds the ${MAX_PAGES}-page preview limit.`);
    if (rendered.images.some(image => image.width > 1_600 || image.height > 1_600)) throw new PreviewRuntimeError(413, 'invalid_output', 'A rendered page exceeds the preview image limit.');
    const pages = rendered.images.map((image: RenderedImage, index: number) => ({
      page: index + 1, width: image.width, height: image.height, filename: basename(image.path), bytes: image.byteLength,
    }));
    const outputBytes = pages.reduce((sum, page) => sum + page.bytes, 0);
    if (outputBytes > MAX_OUTPUT_BYTES) throw new PreviewRuntimeError(413, 'output_too_large', 'The rendered preview exceeds the 100 MB output limit.');
    for (const page of pages) {
      const path = join(pagesDirectory, page.filename);
      await access(path, constants.R_OK);
      const bytes = await readFile(path);
      if (bytes.byteLength !== page.bytes || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        throw new PreviewRuntimeError(500, 'invalid_output', 'The renderer produced an invalid preview page.');
      }
    }
    const text = await extractReadingText(renderSource, pages.length, signal);
    return pages.map((page, index) => ({ ...page, ...(text[index] ? { text: text[index] } : {}) }));
  } finally {
    await converter.dispose();
    await rm(source, { force: true });
    await rm(pdf, { force: true });
  }
}

export class DocumentPreviewRuntime {
  private readonly records = new Map<string, PreviewRecord>();
  private readonly queue: { record: PreviewRecord; input: DocumentPreviewRenderInput }[] = [];
  private active = false;
  private draining?: Promise<void>;
  private disposed = false;
  private root?: string;
  private starting?: Promise<void>;
  private submissionTail: Promise<void> = Promise.resolve();
  private readonly controller = new AbortController();
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly render: DocumentPreviewRender = defaultRender, private readonly now: () => number = Date.now) {}

  async start(): Promise<void> {
    if (this.root) return;
    this.starting ??= mkdtemp(join(resolve(tmpdir()), 'dsh-document-previews-')).then(root => { this.root = root; });
    await this.starting;
    if (this.disposed) {
      const root = this.root;
      this.root = undefined;
      if (root) await rm(root, { recursive: true, force: true });
      throw new PreviewRuntimeError(503, 'unavailable', 'The preview renderer is unavailable.');
    }
    if (!this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => { this.evict().catch(() => {}); }, 5 * 60 * 1000);
      this.cleanupTimer.unref();
    }
  }

  async submit(value: unknown): Promise<PreviewStatus> {
    if (this.disposed) throw new PreviewRuntimeError(503, 'unavailable', 'The preview renderer is unavailable.');
    await this.start();
    const { input, retry } = decodeSubmission(value);
    let release!: () => void;
    const previous = this.submissionTail;
    this.submissionTail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      if (this.disposed) throw new PreviewRuntimeError(503, 'unavailable', 'The preview renderer is unavailable.');
      await this.evict();
      if (this.disposed) throw new PreviewRuntimeError(503, 'unavailable', 'The preview renderer is unavailable.');
      const existing = this.records.get(input.previewId);
      if (existing) {
        if (existing.digest !== input.digest || existing.contentType !== input.contentType || existing.filename !== input.filename) {
          throw new PreviewRuntimeError(409, 'preview_conflict', 'This preview ID belongs to another source version.');
        }
        if (existing.status !== 'failed' || !retry) {
          console.info('Document preview cache hit', { status: existing.status });
          return this.publicStatus(existing);
        }
        await this.remove(existing);
        if (this.disposed) throw new PreviewRuntimeError(503, 'unavailable', 'The preview renderer is unavailable.');
      }
      if (this.active && this.queue.length >= MAX_QUEUED) throw new PreviewRuntimeError(429, 'queue_full', 'The document preview queue is full.');
      const record: PreviewRecord = { previewId: input.previewId, filename: input.filename, contentType: input.contentType,
        digest: input.digest, status: 'preparing', createdAt: this.now(), accessedAt: this.now() };
      this.records.set(record.previewId, record);
      this.queue.push({ record, input });
      this.scheduleDrain();
      return this.publicStatus(record);
    } finally {
      release();
    }
  }

  status(previewId: string): PreviewStatus {
    const record = this.requireRecord(previewId);
    if (record.status === 'ready') record.accessedAt = this.now();
    return this.publicStatus(record);
  }

  async page(previewId: string, page: number): Promise<Uint8Array> {
    const record = this.requireRecord(previewId);
    if (record.status !== 'ready' || !record.directory || !record.pages) throw new PreviewRuntimeError(409, 'preview_not_ready', 'The document preview is not ready.');
    const selected = record.pages.find(candidate => candidate.page === page);
    if (!selected) throw new PreviewRuntimeError(404, 'page_not_found', 'The preview page was not found.');
    record.accessedAt = this.now();
    const bytes = await readFile(join(record.directory, 'pages', selected.filename));
    if (bytes.byteLength !== selected.bytes || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      throw new PreviewRuntimeError(409, 'preview_changed', 'The rendered preview changed before it could be served.');
    }
    return bytes;
  }

  private requireRecord(previewId: string): PreviewRecord {
    if (!previewIdPattern.test(previewId)) throw new PreviewRuntimeError(400, 'invalid_preview_id', 'The preview ID is invalid.');
    const record = this.records.get(previewId);
    if (!record) throw new PreviewRuntimeError(404, 'preview_not_found', 'The document preview was not found.');
    if (record.status !== 'preparing' && this.now() - record.createdAt >= CACHE_TTL_MS) {
      this.records.delete(previewId);
      if (record.directory) rm(record.directory, { recursive: true, force: true }).catch(() => {});
      throw new PreviewRuntimeError(404, 'preview_expired', 'The document preview expired.');
    }
    return record;
  }

  private publicStatus(record: PreviewRecord): PreviewStatus {
    return { previewId: record.previewId, filename: record.filename, contentType: record.contentType,
      rendererVersion: RENDERER_VERSION, status: record.status,
      ...(record.pages ? { pageCount: record.pages.length, pages: record.pages.map(({ page, width, height, text }) => ({ page, width, height, ...(text ? { text } : {}) })) } : {}),
      ...(record.error ? { error: record.error } : {}) };
  }

  private scheduleDrain(): void {
    if (this.draining || this.disposed) return;
    this.draining = this.drain().finally(() => {
      this.draining = undefined;
      if (this.queue.length && !this.disposed) this.scheduleDrain();
    });
    this.draining.catch(() => {});
  }

  private async drain(): Promise<void> {
    if (this.active || this.disposed) return;
    const job = this.queue.shift();
    if (!job) return;
    this.active = true;
    const startedAt = this.now();
    try {
      const directory = await mkdtemp(join(this.root!, `${job.record.previewId}-`));
      job.record.directory = directory;
      this.controller.signal.throwIfAborted();
      const pages = await this.render(job.input, directory, this.controller.signal);
      const outputBytes = pages.reduce((sum, page) => sum + page.bytes + Buffer.byteLength(page.text ?? ''), 0);
      if (!pages.length || pages.length > MAX_PAGES || outputBytes > MAX_OUTPUT_BYTES) throw new PreviewRuntimeError(413, 'invalid_output', 'The rendered preview exceeds its limits.');
      const manifest = { schemaVersion: 1, rendererVersion: RENDERER_VERSION, digest: job.record.digest,
        filename: job.record.filename, contentType: job.record.contentType, pages: pages.map(({ filename: _filename, bytes: _bytes, ...page }) => page) };
      const temporaryManifest = join(directory, 'manifest.json.tmp');
      await writeFile(temporaryManifest, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
      await rename(temporaryManifest, join(directory, 'manifest.json'));
      job.record.pages = pages;
      job.record.outputBytes = outputBytes;
      job.record.status = 'ready';
      job.record.accessedAt = this.now();
      console.info('Document preview rendered', { durationMs: this.now() - startedAt, pages: pages.length, outputBytes });
      await this.evict();
    } catch (error) {
      job.record.status = 'failed';
      job.record.error = safeMessage(error);
      console.warn('Document preview failed', { durationMs: this.now() - startedAt,
        category: error instanceof PreviewRuntimeError ? error.code : String((error as { code?: unknown })?.code ?? 'failed') });
      if (job.record.directory) await rm(job.record.directory, { recursive: true, force: true });
      job.record.directory = undefined;
    } finally {
      this.active = false;
    }
  }

  private async evict(): Promise<void> {
    const now = this.now();
    for (const record of [...this.records.values()]) {
      if (record.status !== 'preparing' && now - record.createdAt >= CACHE_TTL_MS) await this.remove(record);
    }
    let total = [...this.records.values()].reduce((sum, record) => sum + (record.outputBytes ?? 0), 0);
    const ready = [...this.records.values()].filter(record => record.status === 'ready').sort((a, b) => a.accessedAt - b.accessedAt);
    for (const record of ready) {
      if (total <= MAX_CACHE_BYTES) break;
      total -= record.outputBytes ?? 0;
      await this.remove(record);
    }
    const excess = [...this.records.values()].filter(record => record.status !== 'preparing')
      .sort((a, b) => a.accessedAt - b.accessedAt).slice(0, Math.max(0, this.records.size - MAX_RECORDS));
    for (const record of excess) await this.remove(record);
  }

  private async remove(record: PreviewRecord): Promise<void> {
    if (this.records.get(record.previewId) === record) this.records.delete(record.previewId);
    if (record.directory) await rm(record.directory, { recursive: true, force: true });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.controller.abort(new Error('Document preview runtime disposed.'));
    clearInterval(this.cleanupTimer);
    this.queue.length = 0;
    await this.draining?.catch(() => {});
    if (this.root) await rm(this.root, { recursive: true, force: true });
    this.records.clear();
  }
}

const previewJsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };

async function readJson(req: IncomingMessage): Promise<unknown> {
  return readBoundedJson(req, MAX_REQUEST_BYTES, {
    tooLarge: () => new PreviewRuntimeError(413, 'request_too_large', 'The preview request is too large.'),
    invalid: () => new PreviewRuntimeError(400, 'invalid_json', 'The preview request is not valid JSON.'),
  }, { fatalUtf8: false });
}

function json(res: ServerResponse, status: number, value: unknown): void {
  writeJson(res, status, value, previewJsonHeaders);
}

export function installDocumentPreviewRuntime(ctx: { webServer: { register(route: { kind: 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }): () => void } }): () => void {
  const runtime = new DocumentPreviewRuntime();
  const unregister = ctx.webServer.register({ kind: 'prefix', path: '/__office/document-previews', handler: async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://workspace.internal');
      if (url.pathname === '/__office/document-previews' && req.method === 'POST') {
        const status = await runtime.submit(await readJson(req));
        json(res, status.status === 'ready' ? 200 : 202, status);
        return;
      }
      const pageMatch = /^\/__office\/document-previews\/([A-Za-z0-9_-]{16,128})\/pages\/([1-9]\d*)$/u.exec(url.pathname);
      if (pageMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const bytes = await runtime.page(pageMatch[1]!, Number(pageMatch[2]));
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(bytes.byteLength), 'cache-control': 'private, no-store',
          'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
        res.end(req.method === 'HEAD' ? undefined : bytes);
        return;
      }
      const statusMatch = /^\/__office\/document-previews\/([A-Za-z0-9_-]{16,128})$/u.exec(url.pathname);
      if (statusMatch && req.method === 'GET') { json(res, 200, runtime.status(statusMatch[1]!)); return; }
      json(res, 404, { error: { code: 'not_found', message: 'Preview route not found.' } });
    } catch (error) {
      const failure = error instanceof PreviewRuntimeError ? error : new PreviewRuntimeError(500, 'failed', 'The preview request failed.');
      json(res, failure.status, { error: { code: failure.code, message: failure.message } });
    }
  } });
  return () => { unregister(); runtime.dispose().catch(() => {}); };
}
