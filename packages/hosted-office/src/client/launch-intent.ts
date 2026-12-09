export interface PropertyLaunchContext {
  propertyId: string;
  instructionId?: string;
  propertyRevision: number;
  instructionRevision?: number;
}

export const NATIVE_PROPERTY_BOOTSTRAP_EVENT_COUNT = 3;

export function hasNativePropertyBootstrapBoundary(value: { boundEventSeq?: unknown } | null): boolean {
  return value?.boundEventSeq === NATIVE_PROPERTY_BOOTSTRAP_EVENT_COUNT;
}

/** Force native creation instead of reusing an existing blank Workspace member. */
export function freshPropertySessionRequest(
  workspaceId: string,
  createId: () => string = () => crypto.randomUUID(),
): { workspaceId: string; sessionId: string } {
  return { workspaceId, sessionId: createId() };
}

interface LaunchIntent {
  sessionId?: string;
  intent?: 'new' | 'schedule' | 'properties' | 'email' | 'property' | 'valuation' | 'account';
  section?: string;
  destination?: string;
  prompt?: string;
  propertyId?: string;
  instructionId?: string;
  propertyRevision?: number;
  instructionRevision?: number;
  valuationId?: string;
  valuationRevision?: number;
}

interface LaunchEnvelope {
  intent: LaunchIntent | null;
  receipt?: string;
  /** False when another browser tab currently owns the server-side claim. */
  claimed?: boolean;
  /** Bounded server lease delay before this tab should try to claim again. */
  retryAfterMs?: number;
}

interface AppliedLaunchReceipt {
  receipt: string;
  appliedAt: number;
  /** A fresh native Session reserved before the property binding request. */
  sessionId?: string;
  /** Missing means an entry written by the v1 store and is treated as applied. */
  applied?: boolean;
}

export interface LaunchReceiptStore {
  has(receipt: string): boolean;
  mark(receipt: string): void;
  pendingSession(receipt: string): string | undefined;
  rememberSession(receipt: string, sessionId: string): void;
  remove(receipt: string): void;
}

const RECEIPT_STORAGE_KEY = 'dsh-office.applied-launch-receipts.v1';
const MAX_RECEIPTS = 16;
const RECEIPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const LOCK_ATTEMPT_TIMEOUT_MS = 30_000;

function validReceipt(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 256;
}

function validSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 256;
}

/**
 * Remember opaque launch receipts and, while a property launch is pending, the
 * fresh native Session reserved for that receipt. Prompts and property identity
 * are never written to browser storage. The bounded record lets another tab or
 * a later reload retry without creating a second conversation or draft.
 */
type ReceiptStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function createLaunchReceiptStore(storage?: ReceiptStorage | readonly ReceiptStorage[], clock = Date.now): LaunchReceiptStore {
  let memory: AppliedLaunchReceipt[] = [];
  const storages: readonly ReceiptStorage[] = storage === undefined
    ? []
    : Array.isArray(storage) ? storage as readonly ReceiptStorage[] : [storage as ReceiptStorage];

  const normalize = (value: unknown): AppliedLaunchReceipt[] => {
    if (!Array.isArray(value)) return [];
    const cutoff = clock() - RECEIPT_MAX_AGE_MS;
    const valid = value.filter((item): item is AppliedLaunchReceipt => {
      if (typeof item !== 'object' || item === null) return false;
      const candidate = item as Partial<AppliedLaunchReceipt>;
      return validReceipt(candidate.receipt) && typeof candidate.appliedAt === 'number'
        && (candidate.sessionId === undefined || validSessionId(candidate.sessionId))
        && (candidate.applied === undefined || typeof candidate.applied === 'boolean')
        && candidate.appliedAt >= cutoff && candidate.appliedAt <= clock() + 60_000;
    }).sort((a, b) => a.appliedAt - b.appliedAt);
    const newest = new Map<string, AppliedLaunchReceipt>();
    for (const item of valid) {
      const previous = newest.get(item.receipt);
      if (!previous || item.appliedAt > previous.appliedAt
        || item.appliedAt === previous.appliedAt && item.applied !== false && previous.applied === false) {
        newest.set(item.receipt, item);
      }
    }
    return [...newest.values()].slice(-MAX_RECEIPTS);
  };

  const read = (): AppliedLaunchReceipt[] => {
    const combined: AppliedLaunchReceipt[] = [...memory];
    for (const candidate of storages) {
      try {
        const raw = candidate.getItem(RECEIPT_STORAGE_KEY);
        if (raw !== null) combined.push(...normalize(JSON.parse(raw)));
      } catch {
        // Continue through the remaining browser stores.
      }
    }
    return normalize(combined);
  };

  const write = (value: AppliedLaunchReceipt[]) => {
    const next = normalize(value);
    memory = next;
    const encoded = JSON.stringify(next);
    for (const candidate of storages) {
      try { candidate.setItem(RECEIPT_STORAGE_KEY, encoded); }
      catch { /* Try the next store; memory remains useful for this page lifetime. */ }
    }
  };

  return {
    has(receipt) {
      return validReceipt(receipt) && read().some(item => item.receipt === receipt && item.applied !== false);
    },
    mark(receipt) {
      if (!validReceipt(receipt)) return;
      const previous = read().find(item => item.receipt === receipt);
      write([...read().filter(item => item.receipt !== receipt), {
        receipt, appliedAt: clock(), applied: true, ...(previous?.sessionId ? { sessionId: previous.sessionId } : {}),
      }]);
    },
    pendingSession(receipt) {
      if (!validReceipt(receipt)) return undefined;
      return read().find(item => item.receipt === receipt && item.applied === false)?.sessionId;
    },
    rememberSession(receipt, sessionId) {
      if (!validReceipt(receipt) || !validSessionId(sessionId)) return;
      write([...read().filter(item => item.receipt !== receipt), {
        receipt, sessionId, appliedAt: clock(), applied: false,
      }]);
    },
    remove(receipt) {
      if (!validReceipt(receipt)) return;
      write(read().filter(item => item.receipt !== receipt));
    },
  };
}

function browserReceiptStorages(): Storage[] {
  const browser = globalThis as typeof globalThis & { localStorage?: Storage; sessionStorage?: Storage };
  const storages: Storage[] = [];
  for (const candidate of [() => browser.localStorage, () => browser.sessionStorage]) {
    try {
      const storage = candidate();
      if (storage !== undefined) {
        storage.getItem(RECEIPT_STORAGE_KEY);
        storages.push(storage);
      }
    } catch {
      // Some privacy modes expose the property but block access to it.
    }
  }
  return storages;
}

const launchReceiptStore = createLaunchReceiptStore(browserReceiptStorages());

export interface SnapshotStore<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

interface LaunchSession {
  updatedAt: number;
  retainedBy?: Record<string, number | undefined>;
  displayTitle?: string;
  running?: boolean;
  blank?: boolean;
  origin?: 'subagent';
}

export interface LaunchWorkspace {
  workspaceId: string;
  sessionIds: readonly string[];
  createdAt: string;
}

export interface LaunchContext {
  layout: {
    selectPanel(id: string | null): void;
    beginNavigation(): AbortSignal;
  };
  sessions: {
    list: SnapshotStore<{ phase: string; byId: Record<string, LaunchSession | undefined> }>;
    refresh(): Promise<void>;
    binding(id: string): unknown;
    create(options: { workspaceId: string; sessionId?: string }): Promise<string>;
  };
  workspaces: {
    list: SnapshotStore<{ phase: string; items: readonly LaunchWorkspace[] }>;
    create(input: { path: string }): Promise<LaunchWorkspace>;
    initializeDefault(signal?: AbortSignal): Promise<LaunchWorkspace | undefined>;
  };
  uiWorkspace: {
    openSession(id: string): void;
    openWorkspace(id: string, beforeOpen: (sessionId: string) => void): Promise<void>;
  };
  sidebarRight: {
    mounted: SnapshotStore<string | undefined>;
    openTab(kind: string): void;
  };
  conversation: {
    input: {
      requestDraftInitialization(binding: unknown, options: { prompt: string; whenDraftExists: 'replace' | 'keep' }): 'applied' | 'preserved' | 'blocked';
    };
  };
  accountNavigation?: {
    open(section: unknown, destination: unknown, signal: AbortSignal): Promise<void>;
  };
}

interface LaunchLockManager {
  request<T>(name: string, options: { signal: AbortSignal }, callback: () => Promise<T>): Promise<T>;
}

export interface LaunchIntentRestore {
  /** Resolves true when this page load consumed an explicit server launch. */
  readonly completion: Promise<boolean>;
  readonly signal: AbortSignal;
  dispose(): void;
}

async function waitFor<T>(store: SnapshotStore<T>, ready: (value: T) => boolean, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (ready(store.getSnapshot())) return;
  let cleanup: (() => void) | undefined;
  await new Promise<void>(resolve => {
    const check = () => {
      if (signal.aborted || ready(store.getSnapshot())) resolve();
    };
    const unsubscribe = store.subscribe(check);
    signal.addEventListener('abort', check, { once: true });
    check();
    // Dispose after the promise settles, including for stores that notify on subscribe.
    cleanup = () => {
      unsubscribe();
      signal.removeEventListener('abort', check);
    };
  }).finally(() => cleanup?.());
  signal.throwIfAborted();
}

export function selectWorkspace(workspaces: readonly LaunchWorkspace[], sessions: Record<string, LaunchSession | undefined>): LaunchWorkspace | undefined {
  let recent: LaunchWorkspace | undefined;
  let latest = -Infinity;
  for (const workspace of workspaces) {
    let lastSession = -Infinity;
    for (const id of workspace.sessionIds) {
      const session = sessions[id];
      if (session?.retainedBy?.['mainView']) return workspace;
      if (session) lastSession = Math.max(lastSession, session.updatedAt);
    }
    const updated = lastSession === -Infinity ? Date.parse(workspace.createdAt) : lastSession;
    if (!recent || updated > latest) {
      recent = workspace;
      latest = updated;
    }
  }
  return recent;
}

/**
 * Resolve a native private Workspace only after its remote-backed stores have
 * hydrated. A genuinely empty account gets the native controller's default;
 * a loading or disconnected snapshot is never mistaken for an empty account.
 */
export async function resolvePrivateWorkspace(ctx: {
  sessions: Pick<LaunchContext['sessions'], 'list'>;
  workspaces: Pick<LaunchContext['workspaces'], 'list' | 'create' | 'initializeDefault'>;
}, signal: AbortSignal): Promise<LaunchWorkspace> {
  await waitFor(ctx.sessions.list, state => state.phase === 'ready', signal);
  await waitFor(ctx.workspaces.list, state => state.phase === 'ready', signal);
  signal.throwIfAborted();
  let workspace = selectWorkspace(ctx.workspaces.list.getSnapshot().items, ctx.sessions.list.getSnapshot().byId);
  if (workspace) return workspace;

  const initialized = await ctx.workspaces.initializeDefault(signal);
  signal.throwIfAborted();
  workspace = selectWorkspace(ctx.workspaces.list.getSnapshot().items, ctx.sessions.list.getSnapshot().byId) ?? initialized;
  if (!workspace) workspace = await ctx.workspaces.create({ path: '/workspace' });
  signal.throwIfAborted();
  if (!workspace) throw new Error('No private workspace is available for this property chat.');
  return workspace;
}

async function prepareLaunchIntent(ctx: LaunchContext, intent: LaunchIntent, signal: AbortSignal): Promise<void> {
  // Account panels are static shell destinations. Their validated navigation
  // can fence native selection restoration without waiting for remote-backed
  // Session or Workspace stores; mutating launches still hydrate below.
  if (intent.intent === 'account') return;
  if (intent.intent === 'schedule' || intent.intent === 'properties' || intent.intent === 'email') return;
  await waitFor(ctx.sessions.list, state => state.phase === 'ready', signal);
  if (intent.sessionId) {
    if (!ctx.sessions.list.getSnapshot().byId[intent.sessionId]) await ctx.sessions.refresh();
    signal.throwIfAborted();
    if (!ctx.sessions.list.getSnapshot().byId[intent.sessionId]) throw new Error('The saved conversation is unavailable.');
    return;
  }
  if (intent.intent !== 'new' && intent.intent !== 'property' && intent.intent !== 'valuation') throw new Error('Unknown launch destination.');
  await waitFor(ctx.workspaces.list, state => state.phase === 'ready', signal);
}

function propertyContext(intent: LaunchIntent): PropertyLaunchContext | undefined {
  if (!intent.propertyId || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(intent.propertyId)
    || intent.instructionId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(intent.instructionId)
    || !Number.isSafeInteger(intent.propertyRevision) || (intent.propertyRevision ?? 0) <= 0
    || intent.instructionRevision !== undefined && (!Number.isSafeInteger(intent.instructionRevision) || intent.instructionRevision <= 0)
    || intent.prompt !== undefined && intent.prompt.length > 4000) return undefined;
  return {
    propertyId: intent.propertyId,
    ...(intent.instructionId ? { instructionId: intent.instructionId } : {}),
    propertyRevision: intent.propertyRevision!,
    ...(intent.instructionRevision ? { instructionRevision: intent.instructionRevision } : {}),
  };
}

async function bindPropertySession(
  sessionId: string,
  property: PropertyLaunchContext,
  receipt: string,
  signal: AbortSignal,
): Promise<void> {
  const request = { credentials: 'same-origin', signal } as const;
  const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/property-binding`, {
    ...request,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      propertyId: property.propertyId,
      ...(property.instructionId ? { instructionId: property.instructionId } : {}),
      receipt,
      bindingMode: 'launch',
    }),
  });
  if (!response.ok) throw new Error(response.status === 409
    ? 'This property conversation was already opened elsewhere.'
    : 'Could not securely attach the conversation to this property.');
  const value = await response.json().catch(() => null) as {
    sessionId?: unknown;
    propertyId?: unknown;
    instructionId?: unknown;
    propertyRevision?: unknown;
    instructionRevision?: unknown;
    boundEventSeq?: unknown;
    bindingMode?: unknown;
  } | null;
  const expectedInstructionId = property.instructionId ?? null;
  if (value?.sessionId !== sessionId || value.propertyId !== property.propertyId
    || value.instructionId !== expectedInstructionId
    || value.propertyRevision !== property.propertyRevision
    || !hasNativePropertyBootstrapBoundary(value)
    || value.bindingMode !== 'launch'
    || expectedInstructionId === null && value.instructionRevision !== null
    || expectedInstructionId !== null && (!Number.isSafeInteger(value.instructionRevision)
      || (value.instructionRevision as number) <= 0)
    || property.instructionRevision !== undefined && value.instructionRevision !== property.instructionRevision) {
    throw new Error('The property conversation binding could not be verified.');
  }
}

async function bindValuationSession(sessionId: string, receipt: string, signal: AbortSignal): Promise<{ sessionId: string; prompt?: string }> {
  const request = {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ receipt }),
  } as const;
  const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/valuation-binding`, request);
  if (!response.ok) throw new Error('Could not open this valuation draft. Open the case again from Valuations.');
  const value = await response.json() as { sessionId?: unknown; prompt?: unknown };
  if (typeof value.sessionId !== 'string' || !validSessionId(value.sessionId)
    || value.prompt !== undefined && (typeof value.prompt !== 'string' || value.prompt.length > 32_768)) {
    throw new Error('Invalid valuation draft response.');
  }
  return { sessionId: value.sessionId, ...(typeof value.prompt === 'string' ? { prompt: value.prompt } : {}) };
}

async function applyPreparedLaunchIntent(
  ctx: LaunchContext,
  intent: LaunchIntent,
  signal: AbortSignal,
  receipt?: string,
  receipts?: LaunchReceiptStore,
): Promise<void> {
  if (intent.intent === 'account') {
    if (!ctx.accountNavigation) throw new Error('Account navigation is unavailable.');
    // Native persisted-Session restoration also uses beginNavigation(). Starting
    // this navigation cancels that restoration, while a later user selection
    // cancels this signal before a delayed panel registration can steal focus.
    const navigation = AbortSignal.any([signal, ctx.layout.beginNavigation()]);
    try {
      await ctx.accountNavigation.open(intent.section, intent.destination, navigation);
    } catch (error) {
      // A newer native navigation intentionally supersedes this volatile panel
      // choice. Consume its authorised receipt without surfacing a startup
      // failure or retrying the stale destination on the next page load.
      if (!signal.aborted && navigation.aborted) return;
      throw error;
    }
    return;
  }
  if (intent.intent === 'schedule' || intent.intent === 'properties' || intent.intent === 'email') {
    ctx.layout.selectPanel(intent.intent === 'schedule' ? 'schedules' : intent.intent === 'properties' ? 'estate-properties' : 'dsh-email.workbench');
    return;
  }
  if (intent.sessionId) {
    signal.throwIfAborted();
    if (intent.intent === 'valuation' && ctx.sessions.list.getSnapshot().byId[intent.sessionId]?.blank === true) {
      if (!receipt) throw new Error('Invalid private valuation draft launch.');
      const resumed = await bindValuationSession(intent.sessionId, receipt, signal);
      const binding = ctx.sessions.binding(resumed.sessionId);
      if (resumed.sessionId !== intent.sessionId || !binding || !resumed.prompt
        || ctx.conversation.input.requestDraftInitialization(binding, { prompt: resumed.prompt, whenDraftExists: 'keep' }) === 'blocked') {
        throw new Error('Could not prepare the valuation draft.');
      }
    }
    ctx.uiWorkspace.openSession(intent.sessionId);
    return;
  }
  if (intent.intent === 'property' || intent.intent === 'valuation') {
    const valuation = intent.intent === 'valuation';
    const property = propertyContext(intent);
    if (!receipt || !receipts || (valuation ? !intent.valuationId : !property)) throw new Error('Invalid private conversation launch.');
    const workspace = await resolvePrivateWorkspace(ctx, signal);
    let sessionId = receipts.pendingSession(receipt);
    if (!sessionId) {
      sessionId = freshPropertySessionRequest(workspace.workspaceId).sessionId;
      // Reserve before crossing the network. If create commits but its response
      // is lost, the retry refreshes and binds this same native conversation.
      receipts.rememberSession(receipt, sessionId);
    }
    if (!ctx.sessions.list.getSnapshot().byId[sessionId]) {
      await ctx.sessions.refresh();
      if (!ctx.sessions.list.getSnapshot().byId[sessionId]) {
        const created = await ctx.sessions.create({ workspaceId: workspace.workspaceId, sessionId });
        if (created !== sessionId) throw new Error('The reserved property conversation could not be created.');
      }
    }
    signal.throwIfAborted();
    const reserved = sessionId;
    let prompt = intent.prompt?.trim();
    if (valuation) {
      const bound = await bindValuationSession(sessionId, receipt, signal);
      // The server must bind the exact session reserved for this receipt;
      // a different session id means the draft belongs elsewhere.
      if (bound.sessionId !== reserved) throw new Error('The valuation draft belongs to a different conversation.');
      sessionId = bound.sessionId;
      prompt = bound.prompt;
      if (!ctx.sessions.list.getSnapshot().byId[sessionId]) await ctx.sessions.refresh();
    } else if (property) {
      await bindPropertySession(sessionId, property, receipt, signal);
    }
    if (prompt && sessionId === reserved) {
      const binding = ctx.sessions.binding(sessionId);
      const prepared = binding && ctx.conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: valuation ? 'keep' : 'replace' });
      if (prepared !== 'applied' && !(valuation && prepared === 'preserved')) {
        throw new Error('Could not prepare the conversation draft.');
      }
    }
    ctx.uiWorkspace.openSession(sessionId);
    if (property) {
      await waitFor(ctx.sidebarRight.mounted, mounted => mounted === sessionId, signal);
      ctx.sidebarRight.openTab('property-work');
    }
    return;
  }
  if (intent.intent !== 'new') throw new Error('Unknown launch destination.');
  const workspace = await resolvePrivateWorkspace(ctx, signal);
  const prompt = intent.prompt?.trim();
  let opened = false;
  await ctx.uiWorkspace.openWorkspace(workspace.workspaceId, sessionId => {
    signal.throwIfAborted();
    if (prompt) {
      const binding = ctx.sessions.binding(sessionId);
      if (!binding || ctx.conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' }) !== 'applied') {
        throw new Error('Could not prepare the launch draft.');
      }
    }
    opened = true;
  });
  if (!opened) throw new Error('The launch was superseded by another navigation.');
}

async function readLaunchIntent(signal: AbortSignal, claim?: string): Promise<LaunchEnvelope> {
  const request = { credentials: 'same-origin', signal } as const;
  const response = await fetch('/office-launch-intent', {
    ...request,
    method: 'POST',
    ...(claim ? { headers: { 'x-office-launch-claim': claim } } : {}),
  });
  if (!response.ok) throw new Error('Could not retrieve the workspace launch.');
  return response.json() as Promise<LaunchEnvelope>;
}

async function acknowledgeLaunchIntent(receipt: string, claim: string, signal: AbortSignal): Promise<void> {
  const request = { credentials: 'same-origin', signal } as const;
  const acknowledged = await fetch('/office-launch-intent', {
    ...request, method: 'DELETE', headers: { 'x-office-launch-receipt': receipt, 'x-office-launch-claim': claim },
  });
  if (!acknowledged.ok) throw new Error('Could not acknowledge the workspace launch.');
}

function sameLaunch(left: LaunchEnvelope, right: LaunchEnvelope): boolean {
  return left.receipt === right.receipt
    && left.intent?.sessionId === right.intent?.sessionId
    && left.intent?.intent === right.intent?.intent
    && left.intent?.section === right.intent?.section
    && left.intent?.destination === right.intent?.destination
    && left.intent?.prompt === right.intent?.prompt
    && left.intent?.propertyId === right.intent?.propertyId
    && left.intent?.instructionId === right.intent?.instructionId
    && left.intent?.propertyRevision === right.intent?.propertyRevision
    && left.intent?.instructionRevision === right.intent?.instructionRevision
    && left.intent?.valuationId === right.intent?.valuationId
    && left.intent?.valuationRevision === right.intent?.valuationRevision;
}

async function waitForLaunchClaim(milliseconds: number | undefined, signal: AbortSignal): Promise<void> {
  const delay = Number.isFinite(milliseconds) ? Math.max(250, Math.min(61_000, Math.floor(milliseconds!))) : 1000;
  signal.throwIfAborted();
  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => { cleanup(); resolvePromise(); }, delay);
    const aborted = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); };
    signal.addEventListener('abort', aborted, { once: true });
  });
  signal.throwIfAborted();
}

async function applyAndAcknowledgePreparedLaunch(
  ctx: LaunchContext,
  launch: LaunchEnvelope,
  claim: string,
  signal: AbortSignal,
  receipts: LaunchReceiptStore,
): Promise<void> {
  if (!launch.intent || !launch.receipt) return;
  const alreadyApplied = receipts.has(launch.receipt);
  // Account navigation changes only volatile client layout. Reapply it after
  // a reload when a previous DELETE was lost; mutating launches remain
  // protected by the persisted receipt.
  if (!alreadyApplied || launch.intent.intent === 'account') {
    signal.throwIfAborted();
    await applyPreparedLaunchIntent(ctx, launch.intent, signal, launch.receipt, receipts);
    // Persist before acknowledgement: a lost response can then be retried
    // without creating another draft or reopening a completed destination.
    if (!alreadyApplied) receipts.mark(launch.receipt);
  }
  await acknowledgeLaunchIntent(launch.receipt, claim, signal);
  receipts.remove(launch.receipt);
}

/**
 * Keep launch restoration alive for the mounted client lifetime. Native stores
 * can legitimately take longer than a minute to hydrate after a cold start;
 * disposal, rather than wall-clock time, is the safe cancellation boundary.
 */
export function beginLaunchIntentRestore(
  ctx: LaunchContext,
  receipts: LaunchReceiptStore = launchReceiptStore,
  locks: LaunchLockManager | undefined = (globalThis as typeof globalThis & { navigator?: { locks?: LaunchLockManager } }).navigator?.locks,
): LaunchIntentRestore {
  const controller = new AbortController();
  const claim = crypto.randomUUID();
  const completion = (async () => {
    let expected = await readLaunchIntent(controller.signal);
    const hadIntent = Boolean(expected.intent && expected.receipt);
    while (expected.intent && expected.receipt) {
      // Hydration and session refresh happen before locking. A tab that never
      // becomes ready cannot starve another healthy tab, while schedule and
      // already-applied receipts remain independent of native store hydration.
      if (!receipts.has(expected.receipt) || expected.intent.intent === 'account') {
        await prepareLaunchIntent(ctx, expected.intent, controller.signal);
      }
      let replacement: LaunchEnvelope | undefined;
      const consume = async () => {
        const attemptSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(LOCK_ATTEMPT_TIMEOUT_MS)]);
        const current = await readLaunchIntent(attemptSignal, claim);
        if (!current.intent || !current.receipt) return;
        if (!sameLaunch(expected, current)) { replacement = current; return; }
        // The server claim is the correctness boundary when Web Locks are not
        // available and a second tab races this one. Stay alive across the
        // bounded lease so a healthy tab can recover if the owner disappears.
        // Older local fixtures omit `claimed`; a production server always
        // returns it for claim requests.
        if (current.claimed === false) {
          await waitForLaunchClaim(current.retryAfterMs, controller.signal);
          replacement = current;
          return;
        }
        await applyAndAcknowledgePreparedLaunch(ctx, current, claim, attemptSignal, receipts);
      };
      if (locks === undefined) await consume();
      else await locks.request('dsh-office-launch-intent', { signal: controller.signal }, consume);
      if (!replacement) return hadIntent;
      expected = replacement;
    }
    return hadIntent;
  })();
  return {
    completion,
    signal: controller.signal,
    dispose() { controller.abort(); },
  };
}
