import type { IncomingMessage, ServerResponse } from 'node:http';

export interface DocumentPreviewBridgeOptions {
  target: string;
  cookie?: string;
  failure?: string;
  quiescing: boolean;
  prepare(request: IncomingMessage): void;
  proxy: { web(request: IncomingMessage, response: ServerResponse<IncomingMessage>): void };
}

export function isDocumentPreviewBridgeRequest(request: IncomingMessage, target: string): boolean;
export function handleDocumentPreviewBridgeRequest(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>,
  options: DocumentPreviewBridgeOptions,
): boolean;
