import { WorkspaceLiveActivityRuntime } from './workspace-live-activity-runtime.js';

/** HTTP projection of the workspace storage units used by the hosted client. */
export abstract class WorkspaceUnitsRuntime extends WorkspaceLiveActivityRuntime {
  protected async unitRequest(request: Request, unit: string, body: unknown): Promise<Response> {
    if (unit === 'todo') return new Response('Reserved storage unit', { status: 403 });
    const result = request.method === 'GET' ? this.store.loadUnit(unit) : this.store.mutateUnit(unit, body);
    if (request.method !== 'GET' && unit === 'schedule') await this.reconcileScheduleWake();
    return Response.json(result);
  }
}
