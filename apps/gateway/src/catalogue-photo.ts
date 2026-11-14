export const cataloguePhotoRoomLabelPattern = /^[^\p{Cc}\p{Cf}]*$/u;

export function isBrochureCataloguePhotoUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (value !== url.href || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return false;
    if (url.hostname === 'mediaserver.4pm.ie') return /^\/\d+\/l\/[a-z0-9_-]+\.(?:jpe?g|png)$/iu.test(url.pathname);
    return url.hostname === 'coonan.com' && /^\/wp-content\/uploads\/\d{4}\/\d{2}\/[a-z0-9_-]+\.(?:jpe?g|png)$/iu.test(url.pathname);
  } catch {
    return false;
  }
}

export class CataloguePhotoError extends Error {
  constructor(readonly code: 'unavailable' | 'too_large', message: string) { super(message); }
}

export async function fetchCataloguePhoto(url: string, remainingBytes: number, fetcher: typeof fetch = fetch) {
  if (!isBrochureCataloguePhotoUrl(url)) throw new CataloguePhotoError('unavailable', 'The catalogue photo URL is unsupported.');
  const filename = new URL(url).pathname.split('/').at(-1)!;
  const contentType = /\.png$/iu.test(filename) ? 'image/png' : 'image/jpeg';
  const tooLarge = () => new CataloguePhotoError('too_large', 'The selected gallery photos and documents exceed the 20 MB processing limit. Deselect some files and try again.');
  const unavailable = () => new CataloguePhotoError('unavailable', `Could not read gallery photo ${filename}. Check the source or deselect the photo and try again.`);
  if (remainingBytes <= 0) throw tooLarge();
  try {
    const response = await fetcher(url, { headers: { accept: contentType }, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const reportedType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.ok || reportedType !== contentType || Number(response.headers.get('content-length')) > remainingBytes) {
      await response.body?.cancel();
      throw response.ok && reportedType === contentType ? tooLarge() : unavailable();
    }
    // Fetch bodies are byte streams, although the combined Workers and DOM
    // declarations expose the chunk type as `any`.
    const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
    if (!reader) throw unavailable();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > remainingBytes) throw tooLarge();
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const signature = contentType === 'image/png' ? [137, 80, 78, 71, 13, 10, 26, 10] : [255, 216, 255];
    if (!signature.every((value, index) => bytes[index] === value)) throw unavailable();
    return { bytes, filename, contentType };
  } catch (error) {
    if (error instanceof CataloguePhotoError) throw error;
    throw unavailable();
  }
}
