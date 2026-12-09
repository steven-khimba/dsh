import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DocumentPreviewRuntime, PreviewRuntimeError, type DocumentPreviewPage, type DocumentPreviewRender,
  type DocumentPreviewRenderInput,
} from '../packages/hosted-office/src/document-preview-runtime.js';

const pdf = Buffer.from('%PDF-1.4\nsynthetic preview fixture');
const digest = createHash('sha256').update(pdf).digest('hex');
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

function request(previewId = 'preview-0000000001', retry = false) {
  return { previewId, filename: 'report.pdf', contentType: 'application/pdf', digest, bytesBase64: pdf.toString('base64'), retry };
}

function officeRequest(files: Readonly<Record<string, string>>, overrides: Record<string, unknown> = {}) {
  const bytes = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, value]) => [name, strToU8(value)]))));
  return {
    previewId: 'office-preview-0001', filename: 'report.docx',
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    digest: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64'), ...overrides,
  };
}

const baseDocx = { '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document/>' };

async function pageRenderer(_input: DocumentPreviewRenderInput, directory: string, _signal?: AbortSignal) {
  const pages = join(directory, 'pages');
  await mkdir(pages);
  await writeFile(join(pages, 'page-1.png'), png);
  return [{ page: 1, width: 800, height: 1100, filename: 'page-1.png', bytes: png.byteLength }];
}

afterEach(() => { vi.restoreAllMocks(); });

describe('document preview runtime', () => {
  it('deduplicates an immutable source and expires its temporary render', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const render = vi.fn(pageRenderer);
    let now = 1_000;
    const runtime = new DocumentPreviewRuntime(render, () => now);
    try {
      expect((await runtime.submit(request())).status).toBe('preparing');
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
      expect(await runtime.page('preview-0000000001', 1)).toEqual(png);
      expect((await runtime.submit(request())).status).toBe('ready');
      expect(render).toHaveBeenCalledTimes(1);
      now += 60 * 60 * 1000;
      expect(() => runtime.status('preview-0000000001')).toThrow(PreviewRuntimeError);
    } finally { await runtime.dispose(); }
  });

  it('isolates a replacement render from stale expiry cleanup', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const directories: string[] = [];
    const render: DocumentPreviewRender = async (input, directory, signal) => {
      directories.push(directory);
      return pageRenderer(input, directory, signal);
    };
    let now = 1_000;
    const runtime = new DocumentPreviewRuntime(render, () => now);
    try {
      await runtime.submit(request());
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
      now += 60 * 60 * 1000;
      expect(() => runtime.status('preview-0000000001')).toThrow(PreviewRuntimeError);
      await runtime.submit(request());
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
      expect(directories).toHaveLength(2);
      expect(directories[1]).not.toBe(directories[0]);
    } finally { await runtime.dispose(); }
  });

  it('retains a safe failed state until an explicit retry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let attempt = 0;
    const render: DocumentPreviewRender = async (input, directory, signal) => {
      attempt++;
      if (attempt === 1) throw new PreviewRuntimeError(415, 'invalid_document', 'The test document is invalid.');
      return pageRenderer(input, directory, signal);
    };
    const runtime = new DocumentPreviewRuntime(render);
    try {
      await runtime.submit(request());
      await vi.waitFor(() => expect(runtime.status('preview-0000000001')).toMatchObject({ status: 'failed', error: 'The test document is invalid.' }));
      expect((await runtime.submit(request())).status).toBe('failed');
      expect(attempt).toBe(1);
      expect((await runtime.submit(request('preview-0000000001', true))).status).toBe('preparing');
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
      expect(attempt).toBe(2);
    } finally { await runtime.dispose(); }
  });

  it('coalesces simultaneous retries of the same failed preview', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let attempt = 0;
    const render: DocumentPreviewRender = async (input, directory, signal) => {
      attempt++;
      if (attempt === 1) throw new PreviewRuntimeError(415, 'invalid_document', 'The test document is invalid.');
      return pageRenderer(input, directory, signal);
    };
    const runtime = new DocumentPreviewRuntime(render);
    try {
      await runtime.submit(request());
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('failed'));
      const retries = await Promise.all([
        runtime.submit(request('preview-0000000001', true)),
        runtime.submit(request('preview-0000000001', true)),
      ]);
      expect(retries.map(result => result.status)).toEqual(['preparing', 'preparing']);
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
      expect(attempt).toBe(2);
    } finally { await runtime.dispose(); }
  });

  it('bounds one active render to four queued renders', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const render: DocumentPreviewRender = async (input, directory, signal) => {
      await gate;
      return pageRenderer(input, directory, signal);
    };
    const runtime = new DocumentPreviewRuntime(render);
    try {
      for (let index = 1; index <= 5; index++) await runtime.submit(request(`preview-${String(index).padStart(10, '0')}`));
      await expect(runtime.submit(request('preview-0000000006'))).rejects.toMatchObject({ status: 429, code: 'queue_full' });
      release();
      await vi.waitFor(() => expect(runtime.status('preview-0000000005').status).toBe('ready'));
    } finally { await runtime.dispose(); }
  });

  it('rejects a preview ID reused for different immutable bytes', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const runtime = new DocumentPreviewRuntime(pageRenderer);
    try {
      await runtime.submit(request());
      await expect(runtime.submit({ ...request(), filename: 'other.pdf' })).rejects.toMatchObject({ status: 409, code: 'preview_conflict' });
    } finally { await runtime.dispose(); }
  });

  it('accepts a generated file stored under a nested workspace path', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const render = vi.fn(pageRenderer);
    const runtime = new DocumentPreviewRuntime(render);
    try {
      expect((await runtime.submit({ ...request(), filename: 'output/reports/report.pdf' })).status).toBe('preparing');
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
      expect(render).toHaveBeenCalledOnce();
      expect(render.mock.calls[0]?.[0].filename).toBe('output/reports/report.pdf');
    } finally { await runtime.dispose(); }
  });

  it('rejects mismatched bytes, unsupported types, and false PDF signatures before rendering', async () => {
    const render = vi.fn(pageRenderer) as DocumentPreviewRender;
    const runtime = new DocumentPreviewRuntime(render);
    try {
      await expect(runtime.submit({ ...request(), digest: '0'.repeat(64) })).rejects.toMatchObject({ status: 409, code: 'digest_mismatch' });
      await expect(runtime.submit({ ...request(), contentType: 'text/plain', filename: 'report.txt' })).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      const falsePdf = Buffer.from('plain text');
      await expect(runtime.submit({ ...request(), digest: createHash('sha256').update(falsePdf).digest('hex'), bytesBase64: falsePdf.toString('base64') }))
        .rejects.toMatchObject({ status: 415, code: 'invalid_document' });
      expect(render).not.toHaveBeenCalled();
    } finally { await runtime.dispose(); }
  });

  it('rejects mismatched local and central Office archive names', async () => {
    const runtime = new DocumentPreviewRuntime(pageRenderer);
    try {
      const original = officeRequest(baseDocx);
      const bytes = Buffer.from(original.bytesBase64, 'base64');
      bytes[30] = bytes[30]! ^ 1;
      await expect(runtime.submit({ ...original, digest: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64') }))
        .rejects.toMatchObject({ status: 415, code: 'invalid_document' });
    } finally { await runtime.dispose(); }
  });

  it('rejects an archive signature that does not end exactly at EOF', async () => {
    const runtime = new DocumentPreviewRuntime(pageRenderer);
    try {
      const original = officeRequest(baseDocx);
      const bytes = Buffer.from(original.bytesBase64, 'base64');
      // Trailing garbage after the real EOCD: the record plus its (zero-length)
      // comment no longer ends at EOF, so the archive is ambiguous.
      const trailed = Buffer.concat([bytes, Buffer.from('trailing-garbage')]);
      await expect(runtime.submit({ ...original, digest: createHash('sha256').update(trailed).digest('hex'), bytesBase64: trailed.toString('base64') }))
        .rejects.toMatchObject({ status: 415, code: 'invalid_document' });
      // A fake EOCD signature inside trailing data with a bogus comment length
      // must not be accepted in place of the real record.
      const fake = Buffer.alloc(22);
      fake.set([0x50, 0x4b, 0x05, 0x06], 0);
      fake.writeUInt16LE(7, 20);
      const withFake = Buffer.concat([bytes, fake]);
      await expect(runtime.submit({ ...original, digest: createHash('sha256').update(withFake).digest('hex'), bytesBase64: withFake.toString('base64') }))
        .rejects.toMatchObject({ status: 415, code: 'invalid_document' });
    } finally { await runtime.dispose(); }
  });

  it('rejects alternate Unicode archive paths', async () => {
    const bytes = Buffer.from(zipSync({
      '[Content_Types].xml': strToU8('<Types/>'),
      'word/document.xml': strToU8('<document/>'),
      'word/harmless.xml': [strToU8('content'), { extra: { 0x7075: strToU8('alternate path') } }],
    }));
    const runtime = new DocumentPreviewRuntime(pageRenderer);
    try {
      await expect(runtime.submit({ ...officeRequest(baseDocx), digest: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64') }))
        .rejects.toMatchObject({ status: 415, code: 'invalid_document' });
    } finally { await runtime.dispose(); }
  });

  it('rejects ambiguous Office archive paths', async () => {
    const runtime = new DocumentPreviewRuntime(pageRenderer);
    try {
      for (const [index, path] of ['word/./vbaProject.bin', 'word//_rels/document.xml.rels'].entries()) {
        await expect(runtime.submit(officeRequest({ ...baseDocx, [path]: 'content' }, { previewId: `office-path-${index.toString().padStart(8, '0')}` })))
          .rejects.toMatchObject({ status: 415, code: 'invalid_document' });
      }
    } finally { await runtime.dispose(); }
  });

  it('rejects encoded and prefixed external relationships and XML declarations that define entities', async () => {
    const render = vi.fn(pageRenderer);
    const runtime = new DocumentPreviewRuntime(render);
    try {
      const relationships = [
        '<r:Relationships xmlns:r="http://schemas.openxmlformats.org/package/2006/relationships"><r:Relationship Type="image" Target="https://example.invalid/image" TargetMode="External"/></r:Relationships>',
        '<Relationships><Relationship Type="image" Target="https://example.invalid/image" TargetMode="Ext&#101;rnal"/></Relationships>',
        '<!DOCTYPE Relationships [<!ENTITY mode "External">]><Relationships><Relationship Type="image" Target="https://example.invalid/image" TargetMode="&mode;"/></Relationships>',
      ];
      for (const [index, xml] of relationships.entries()) {
        await expect(runtime.submit(officeRequest({ ...baseDocx, 'word/_rels/document.xml.rels': xml }, { previewId: `office-unsafe-${index.toString().padStart(8, '0')}` })))
          .rejects.toMatchObject({ status: 415, code: 'unsafe_document' });
      }
      expect(render).not.toHaveBeenCalled();
    } finally { await runtime.dispose(); }
  });

  it('rejects active and fetched Office content but accepts passive external hyperlinks', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const render = vi.fn(pageRenderer) as DocumentPreviewRender;
    const runtime = new DocumentPreviewRuntime(render);
    try {
      await expect(runtime.submit(officeRequest({ ...baseDocx, 'word/vbaProject.bin': 'macro' })))
        .rejects.toMatchObject({ status: 415, code: 'unsafe_document' });
      await expect(runtime.submit(officeRequest({ ...baseDocx, 'word/_rels/document.xml.rels':
        '<Relationships><Relationship Type="image" Target="https://example.invalid/image.png" TargetMode="External"/></Relationships>',
      }, { previewId: 'office-preview-0002' }))).rejects.toMatchObject({ status: 415, code: 'unsafe_document' });
      expect((await runtime.submit(officeRequest({ ...baseDocx, 'word/_rels/document.xml.rels':
        '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/" TargetMode="External"/></Relationships>',
      }, { previewId: 'office-preview-0003' }))).status).toBe('preparing');
      await vi.waitFor(() => expect(runtime.status('office-preview-0003').status).toBe('ready'));
      expect(render).toHaveBeenCalledTimes(1);
    } finally { await runtime.dispose(); }
  });

  it('rejects a declared Office type whose required package part is absent', async () => {
    const runtime = new DocumentPreviewRuntime(pageRenderer);
    try {
      await expect(runtime.submit(officeRequest({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<workbook/>' })))
        .rejects.toMatchObject({ status: 415, code: 'invalid_document' });
    } finally { await runtime.dispose(); }
  });

  it('publishes no partial preview when the renderer exceeds the page limit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const render: DocumentPreviewRender = async () => Array.from({ length: 101 }, (_, index) => ({
      page: index + 1, width: 1, height: 1, filename: `page-${String(index + 1)}.png`, bytes: 1,
    }));
    const runtime = new DocumentPreviewRuntime(render);
    try {
      await runtime.submit(request());
      await vi.waitFor(() => expect(runtime.status('preview-0000000001')).toMatchObject({ status: 'failed', error: 'The rendered preview exceeds its limits.' }));
      await expect(runtime.page('preview-0000000001', 1)).rejects.toMatchObject({ status: 409, code: 'preview_not_ready' });
    } finally { await runtime.dispose(); }
  });

  it('detects a rendered page changed after its manifest was published', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    let pagePath = '';
    const render: DocumentPreviewRender = async (input, directory, signal) => {
      const result = await pageRenderer(input, directory, signal);
      pagePath = join(directory, 'pages', 'page-1.png');
      return result;
    };
    const runtime = new DocumentPreviewRuntime(render);
    try {
      await runtime.submit(request());
      await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
      await writeFile(pagePath, Buffer.from('changed'));
      await expect(runtime.page('preview-0000000001', 1)).rejects.toMatchObject({ status: 409, code: 'preview_changed' });
    } finally { await runtime.dispose(); }
  });

  it('aborts active work and waits for cleanup when disposed', async () => {
    const render = vi.fn(async () => new Promise<DocumentPreviewPage[]>(() => {})) as unknown as DocumentPreviewRender;
    const runtime = new DocumentPreviewRuntime(render);
    await runtime.submit(request());
    await runtime.dispose();
    expect(render).not.toHaveBeenCalled();
    await expect(runtime.submit(request())).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });

  it('does not enqueue a submission when disposal begins during eviction', async () => {
    let disposeDuringEviction = false;
    let disposal: Promise<void> | undefined;
    const now = () => {
      if (disposeDuringEviction) {
        disposeDuringEviction = false;
        disposal ??= runtime.dispose();
      }
      return Date.now();
    };
    const runtime = new DocumentPreviewRuntime(pageRenderer, now);
    await runtime.submit(request());
    await vi.waitFor(() => expect(runtime.status('preview-0000000001').status).toBe('ready'));
    disposeDuringEviction = true;
    await expect(runtime.submit(request('preview-0000000002'))).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    await disposal;
    await expect(runtime.submit(request('preview-0000000003'))).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });

  it('cleans up startup when disposed before its temporary directory is ready', async () => {
    const runtime = new DocumentPreviewRuntime(pageRenderer);
    const submission = runtime.submit(request());
    await runtime.dispose();
    await expect(submission).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    const state = runtime as unknown as { root?: string; cleanupTimer?: ReturnType<typeof setInterval> };
    expect(state.root).toBeUndefined();
    expect(state.cleanupTimer).toBeUndefined();
  });
});
