export type DocumentPreviewSource =
  | { readonly owner: 'crm'; readonly documentId: string }
  | { readonly owner: 'crm-brochure'; readonly brochureId: string; readonly artifactId: string }
  | { readonly owner: 'crm-draft-brochure'; readonly propertyId: string; readonly instructionId?: string }
  | { readonly owner: 'estate-asset'; readonly scope: 'property' | 'brand'; readonly assetId: string; readonly propertyId?: string }
  | { readonly owner: 'estate-campaign'; readonly campaignId: string; readonly fileId: string }
  | { readonly owner: 'workspace-result'; readonly sessionId: string; readonly referenceId: string }
  | { readonly owner: 'workspace-event'; readonly sessionId: string; readonly eventSeq: number; readonly index: number }
  | { readonly owner: 'workspace-file'; readonly artifactId: string; readonly artifactVersion: number; readonly digest?: string; readonly bytes: number };

export interface DocumentPreviewRequest {
  readonly source: DocumentPreviewSource;
  readonly filename?: string | undefined;
  readonly contentType?: string | undefined;
  readonly downloadUrl?: string | undefined;
  /** Called only after a rendered page has loaded successfully. */
  readonly onPageDisplayed?: () => void;
}

export interface DocumentPreviewChat {
  addExcerpt(excerpt: { readonly filename: string; readonly page: number; readonly text: string }): boolean;
  focus(): void;
}

export const DOCUMENT_PREVIEW_EVENT = 'dsh-office:document-preview';

export function openDocumentPreview(request: DocumentPreviewRequest): void {
  window.dispatchEvent(new CustomEvent<DocumentPreviewRequest>(DOCUMENT_PREVIEW_EVENT, { detail: request }));
}

export function isPreviewableDocument(contentType: string, filename = ''): boolean {
  const type = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return type === 'application/pdf'
    || type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    || type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    || type === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    || /\.(?:pdf|docx|xlsx|pptx)$/iu.test(filename);
}

declare global {
  interface WindowEventMap { [DOCUMENT_PREVIEW_EVENT]: CustomEvent<DocumentPreviewRequest> }
}
