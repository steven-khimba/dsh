import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

export const nativeSessionFollowBridgePath: '/__office/native-session-follow';

export function handleNativeSessionFollowUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  dependencies: {
    cookie?: string;
    quiescing: boolean;
    prepare(request: IncomingMessage): void;
    proxy: { ws(request: IncomingMessage, socket: Duplex, head: Buffer): void };
  },
): boolean;
