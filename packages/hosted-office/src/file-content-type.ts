import { extname } from 'node:path';

const contentTypes = new Map([
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.json', 'application/json'], ['.txt', 'text/plain'], ['.csv', 'text/csv'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
]);

export function contentTypeForFilename(filename: string): string {
  return contentTypes.get(extname(filename).toLowerCase()) ?? 'application/octet-stream';
}
