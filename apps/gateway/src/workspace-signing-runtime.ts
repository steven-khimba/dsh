import { handleSignudocRequest } from './signudoc.js';
import { WorkspaceUnitsRuntime } from './workspace-units-runtime.js';

/**
 * Document signing broker. The container posts a PDF and envelope metadata to
 * `/signudoc/*` on its private runtime; the API key never leaves the Worker.
 */
export abstract class WorkspaceSigningRuntime extends WorkspaceUnitsRuntime {
  async signudocRequest(request: Request): Promise<Response> {
    const workspace = await this.record();
    return handleSignudocRequest(this.env, {
      userId: workspace.user_id, organisationId: workspace.organisation_id,
    }, request);
  }
}
