export declare const BROWSER_REMOTE_ENDPOINTS: readonly string[];
export declare const BROWSER_REMOTE_EVENTS: readonly string[];
export declare const BROWSER_DENIED_BODY_DRAIN_LIMIT: number;
export declare const BROWSER_FETCH_ROUTES: Readonly<Record<string, Readonly<{
  methods: readonly string[];
  actions?: readonly string[];
  bodyLimit?: number;
  contentType?: string;
}>>>;

export declare function browserRemoteAllowed(endpoint: string): boolean;
export declare function browserEventAllowed(event: string): boolean;
export declare function browserFetchAllowed(request: Request): Promise<boolean>;
export declare function drainDeniedBrowserRequest(request: Request): Promise<boolean>;
export declare function browserPolicySource(): string;
