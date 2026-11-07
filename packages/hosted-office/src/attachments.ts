import { relative, sep } from 'node:path';
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local';
import type { SaveImageAttachment, SaveFileAttachment, SaveFileStreamAttachment } from '@deepseek-ai/dsh-attachment';
import { persistFile } from './files.js';
export class DurableAttachments extends LocalAttachmentStore {
  private async commit(path: string) {
    // The local backend uses attachments/v1; preserve the version directory for native restore.
    const rel = relative(process.env.DSH_HOME ?? '/data/dsh', path).split(sep).join('/');
    if (!rel.startsWith('attachments/')) throw new Error('Invalid attachment root');
    await persistFile(path, `__attachments__/${rel.slice('attachments/'.length)}`, 'attachment');
  }
  override async saveImages(inputs: readonly SaveImageAttachment[]) { const refs = await super.saveImages(inputs); for (const ref of refs) await this.commit(this.imageHostPath(ref)); return refs; }
  override async saveFile(input: SaveFileAttachment) { if (input.data.byteLength > 52428800) throw new Error('File exceeds 50 MB'); const ref = await super.saveFile(input); await this.commit(this.fileHostPath(ref)); return ref; }
  override async saveFileStream(input: SaveFileStreamAttachment) {
    const source = input.data;
    const chunks = (async function* () { let total = 0; for await (const chunk of source) { total += chunk.byteLength; if (total > 52428800) throw new Error('File exceeds 50 MB'); yield chunk; } })();
    const ref = await super.saveFileStream({ ...input, data: chunks }); await this.commit(this.fileHostPath(ref)); return ref;
  }
}
