import { afterEach, expect, it, vi } from 'vitest';
import type { AgencyEmailAddress } from '../apps/frontend/src/adapters/agency-email-client.js';
const load = vi.hoisted(() => vi.fn());
vi.mock('../apps/frontend/src/adapters/agency-email-client.js', () => ({ loadAgencyEmailAddresses: load }));
import { createEmailDirectory } from '../apps/frontend/src/workspace.js';

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('retains an active mailbox during same-organisation refresh but clears it on identity change', async () => {
  vi.stubGlobal('window', new EventTarget());
  let organisationId = 'agency-a';
  let notify = () => {};
  const directory = createEmailDirectory({ getSnapshot: () => ({ organisationId }), subscribe: listener => { notify = listener; return () => {}; } });
  load.mockResolvedValueOnce([]);
  const stop = directory.start();
  await vi.waitFor(() => { expect(directory.getSnapshot().loading).toBe(false); });
  let resolve!: (value: readonly AgencyEmailAddress[]) => void;
  load.mockImplementationOnce(() => new Promise<readonly AgencyEmailAddress[]>(done => { resolve = done; }));
  notify();
  expect(directory.getSnapshot()).toMatchObject({ organisationId: 'agency-a', loading: false });
  resolve([]);
  await Promise.resolve();
  load.mockRejectedValueOnce(new Error('Directory unavailable'));
  notify();
  await vi.waitFor(() => { expect(directory.getSnapshot().error).toBe('Directory unavailable'); });
  load.mockImplementationOnce(() => new Promise(() => {}));
  notify();
  expect(directory.getSnapshot()).toMatchObject({ loading: true, error: '' });
  load.mockImplementationOnce(() => new Promise(() => {}));
  organisationId = 'agency-b';
  notify();
  expect(directory.getSnapshot()).toMatchObject({ organisationId: 'agency-b', addresses: [], loading: true });
  stop();
});
