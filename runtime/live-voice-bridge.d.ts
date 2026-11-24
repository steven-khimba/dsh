import type { IncomingMessage, ServerResponse } from 'node:http';

export interface LiveVoiceBridgeOptions {
  target: string;
  cookie?: string;
  failure?: string;
  quiescing: boolean;
}

export function isLiveVoiceBridgeRequest(request: IncomingMessage, target: string): boolean;
export function liveVoiceBridgeTimeout(pathname: string): number;
export function handleLiveVoiceBridgeRequest(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>,
  options: LiveVoiceBridgeOptions,
): Promise<boolean>;
