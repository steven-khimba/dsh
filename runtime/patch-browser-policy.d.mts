export interface BrowserPolicyPaths {
  gatewayPath?: string | URL;
  connectionPath?: string | URL;
}

export declare function patchGatewaySource(source: string): string;
export declare function patchConnectionSource(source: string): string;
export declare function patchBrowserPolicy(paths?: BrowserPolicyPaths): Promise<void>;
export declare function assertBrowserPolicyUnpatched(paths?: BrowserPolicyPaths): Promise<void>;
