import { realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeSessionCreate } from '../packages/hosted-office/src/native-session-create.js';

const cwd = realpathSync(process.cwd());
const id = `ios-${'A'.repeat(43)}`;
const firstAdmission = 'f4c7b00d-8975-4f43-af0f-229f5ff93d22';
const secondAdmission = 'e0c7d998-987f-4e64-a3f3-b7e7e621b04f';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function stored(title = 'Untitled conversation', eventCount = 0) {
  return { header: { id, cwd, createdAt: 15 }, title, eventCount, revision: String(eventCount) };
}

function fixture(initial: ReturnType<typeof stored> | null = null) {
  type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  let handler: Handler | undefined;
  let head = initial;
  const sessionIds: string[] = [];
  const archivedSessionIds: string[] = [];
  const workspace = { id: 'default-workspace', path: cwd, sessionIds,
    attachSession: vi.fn(async (sessionId: string) => { sessionIds.push(sessionId); }) };
  const create = vi.fn(async (input: { sessionId: string }) => {
    head = stored();
    sessionIds.push(input.sessionId);
    return { sessionId: input.sessionId };
  });
  const flushSession = vi.fn(async () => 0);
  const durableSummary = vi.fn(async () => head);
  const authority = vi.fn(async (_url: URL, _request: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', authority);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', cwd);
  const context = {
    webServer: { register: (route: { path: string; handler: Handler }) => {
      expect(route.path).toBe('/__office/native-session-create');
      handler = route.handler;
      return () => {};
    } },
    sessionController: { create }, workspaceRegistry: { list: () => [workspace], archivedSessionIds },
  } as unknown as Parameters<typeof installNativeSessionCreate>[0];
  const persistence = { flushSession, durableSummary } as unknown as Parameters<typeof installNativeSessionCreate>[1];
  installNativeSessionCreate(context, persistence, () => false);
  async function request(admission = firstAdmission) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ conversationId: id }))]), {
      method: 'POST', headers: { 'x-office-conversation-admission': admission },
    }) as unknown as IncomingMessage;
    let status = 0;
    let body: unknown;
    const res = { destroyed: false, writeHead: (value: number) => { status = value; },
      end: (value: string) => { body = JSON.parse(value) as unknown; } } as unknown as ServerResponse;
    if (!handler) throw new Error('Create route was not registered');
    await handler(req, res);
    return { status, body };
  }
  return { request, create, flushSession, authority, durableSummary, workspace, archivedSessionIds,
    persist: (summary: ReturnType<typeof stored>) => { head = summary; } };
}

it('serializes simultaneous retries and returns the durable conversation even after it is used', async () => {
  const runtime = fixture();
  let finishCreate!: () => void;
  runtime.create.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finishCreate = resolve; });
    runtime.persist(stored());
    runtime.workspace.sessionIds.push(id);
    return { sessionId: id };
  });
  const first = runtime.request();
  await vi.waitFor(() => expect(runtime.create).toHaveBeenCalledOnce());
  const second = runtime.request(secondAdmission);
  finishCreate();
  expect(await first).toEqual({ status: 200, body: { id, title: 'Untitled conversation', createdAt: 15, eventCount: 0, revision: '0' } });
  expect(await second).toMatchObject({ status: 200, body: { id, revision: '0' } });
  expect(runtime.create).toHaveBeenCalledExactlyOnceWith({ sessionId: id, workspaceId: 'default-workspace' });
  expect(runtime.flushSession).toHaveBeenCalledOnce();
  runtime.persist(stored('Used conversation', 3));
  expect(await runtime.request()).toMatchObject({ status: 200, body: { id, title: 'Used conversation', revision: '3' } });
  expect(runtime.create).toHaveBeenCalledOnce();
});

it('repairs only a matching existing workspace attachment and never creates again', async () => {
  const runtime = fixture(stored());
  expect(await runtime.request()).toMatchObject({ status: 200 });
  expect(runtime.workspace.attachSession).toHaveBeenCalledExactlyOnceWith(id);
  runtime.workspace.sessionIds.length = 0;
  runtime.archivedSessionIds.push(id);
  expect(await runtime.request()).toMatchObject({ status: 200 });
  expect(runtime.workspace.attachSession).toHaveBeenCalledOnce();
  expect(runtime.create).not.toHaveBeenCalled();
});

it('leaves an unauthorised creation untouched and rejects a different minted identity', async () => {
  const runtime = fixture();
  runtime.authority.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await runtime.request()).toMatchObject({ status: 401, body: { code: 'authentication_required' } });
  expect(runtime.create).not.toHaveBeenCalled();
  runtime.create.mockResolvedValueOnce({ sessionId: 'unexpected' });
  expect(await runtime.request()).toMatchObject({ status: 503 });
  expect(runtime.flushSession).not.toHaveBeenCalled();
});
