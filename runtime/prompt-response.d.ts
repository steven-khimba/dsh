export interface PromptResponseClassification {
  disposition: 'accepted' | 'rejected' | 'ambiguous';
  envelope?: unknown;
}

export function promptResponse(text: string): PromptResponseClassification;
