export interface EstateDemoTransport {
  readonly origin: string;
  readonly user: string;
  readonly token: string;
  readonly path: string;
}

export declare function createEstateDemoFetch(originalFetch: typeof fetch, gateway: string): typeof fetch;
export declare const estateDemoTransport: EstateDemoTransport;
