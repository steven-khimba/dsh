declare module 'http-proxy' {
  import type { IncomingMessage, ServerResponse } from 'node:http';
  import type { Duplex } from 'node:stream';

  interface ProxyServer {
    on(event: 'error', listener: (error: Error, request: IncomingMessage, response: ServerResponse | Duplex) => void): this;
    on(event: 'proxyRes', listener: (response: IncomingMessage) => void): this;
    web(request: IncomingMessage, response: ServerResponse): void;
    ws(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  }

  const httpProxy: {
    createProxyServer(options: { target: string; ws: boolean; changeOrigin: boolean }): ProxyServer;
  };
  export default httpProxy;
}
