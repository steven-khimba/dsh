type OutboundHandler = (request: Request, env: any, context: { containerId: string; params?: unknown }) => Response | Promise<Response>;
type OutboundSelection = { method: string; params?: unknown };

// The real SDK stores named handlers outside the constructor, keyed by class name.
// Its inherited static setter populates this registry; a derived static class field
// shadows the setter and therefore deliberately does not register anything here.
const outboundHandlersRegistry = new Map<string, Record<string, OutboundHandler>>();

export class Container<T> {
  static get outboundHandlers(): Record<string, OutboundHandler> | undefined {
    return outboundHandlersRegistry.get(this.name);
  }
  static set outboundHandlers(handlers: Record<string, OutboundHandler>) {
    outboundHandlersRegistry.set(this.name, { ...outboundHandlersRegistry.get(this.name), ...handlers });
  }
  private outboundByHostOverrides: Record<string, OutboundSelection> = {};
  private schedules = new Map<string, { taskId: string; callback: string; payload?: unknown; time: number; type: 'scheduled' | 'delayed'; delayInSeconds?: number }>();
  // Mirror the pinned SDK fields involved in stop/start ordering closely
  // enough for lifecycle regressions to exercise a pending onStop.
  protected container = { running: false };
  testPendingStop = false;
  constructor(protected ctx: any, protected env: T) {}
  async fetch(_request: Request) { return new Response('Container fetch is not implemented by this test double', { status: 501 }); }
  async getState() { return { status: 'stopped' }; }
  async alarm(_alarmProps?: unknown) {
    for (const row of [...this.schedules.values()].filter(item => item.time * 1000 <= Date.now())) {
      try { await (this as any)[row.callback](row.payload); } catch { /* SDK consumes callback errors */ }
      this.schedules.delete(row.taskId);
    }
    if (this.schedules.size) await this.scheduleNextAlarm();
    else await this.ctx.storage.deleteAlarm?.();
  }
  async stop() {
    if (this.container.running) this.container.running = false;
    if (this.testPendingStop) {
      this.testPendingStop = false;
      await (this as any).onStop?.({ exitCode: 0, reason: 'exit' });
    }
  }
  renewActivityTimeout() {}
  async schedule(when: Date | number, callback: string, payload?: unknown) {
    if (typeof (this as any)[callback] !== 'function') throw new Error(`this.${callback} is not a function`);
    const taskId = Math.random().toString(36).slice(2);
    const delayed = typeof when === 'number';
    const row = { taskId, callback, payload,
      time: Math.floor(delayed ? Date.now() / 1000 + when : when.getTime() / 1000),
      type: delayed ? 'delayed' as const : 'scheduled' as const,
      ...(delayed ? { delayInSeconds: when } : {}),
    };
    this.schedules.set(taskId, row);
    await this.scheduleNextAlarm();
    return row;
  }
  async scheduleNextAlarm(ms = 1000) {
    await this.ctx.storage.setAlarm?.(Date.now() + ms);
    await this.ctx.storage.sync?.();
  }
  deleteSchedules(callback: string) {
    for (const [id, row] of this.schedules) if (row.callback === callback) this.schedules.delete(id);
  }
  async listSchedules(callback: string) {
    return [...this.schedules.values()].filter(row => row.callback === callback);
  }
  async getSchedule(taskId: string) { return this.schedules.get(taskId); }
  private validateOutboundHandlerMethodName(methodName: string) {
    const handlers = outboundHandlersRegistry.get(this.constructor.name);
    if (!handlers || !(methodName in handlers)) {
      throw new Error(`Outbound handler method '${methodName}' not found in outboundHandlers for ${this.constructor.name}`);
    }
  }
  async setOutboundByHost(hostname: string, methodName: string, ...params: [] | [unknown]) {
    this.validateOutboundHandlerMethodName(methodName);
    this.outboundByHostOverrides[hostname] = params.length === 0 ? { method: methodName } : { method: methodName, params: params[0] };
  }
  /** Test-only selection through the same class-name registry used during validation. */
  selectedOutboundByHost(hostname: string) {
    const selected = this.outboundByHostOverrides[hostname];
    if (!selected) return undefined;
    const handler = outboundHandlersRegistry.get(this.constructor.name)?.[selected.method];
    return handler ? { ...selected, handler } : undefined;
  }
}
export class ContainerProxy {}
