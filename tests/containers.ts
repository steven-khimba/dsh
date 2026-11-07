export class Container<T> {
  constructor(protected ctx: any, protected env: T) {}
  async getState() { return { status: 'stopped' }; }
  renewActivityTimeout() {}
}
export class ContainerProxy {}
