export class DurableObject<T> { constructor(protected ctx: any, protected env: T) {} }
export class WorkerEntrypoint<T> { constructor(protected ctx: any, protected env: T) {} }
