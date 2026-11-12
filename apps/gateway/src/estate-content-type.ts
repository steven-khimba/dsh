/** Resolve the accepted font type when an upload uses a generic binary MIME type. */
export function estateContentType(contentType: string, filename: string): string {
  if (!['application/octet-stream', 'application/font-sfnt'].includes(contentType)) return contentType;
  const extension = filename.toLowerCase().split('.').pop();
  return extension === 'ttf' ? 'font/ttf' : extension === 'otf' ? 'font/otf' : extension === 'woff' ? 'font/woff' : extension === 'woff2' ? 'font/woff2' : contentType;
}
