import { useEffect, useMemo, useRef } from 'react';
import { createOfficeClient, type OfficeClient } from './office-client.js';

/** Own one account transport per agency and cancel all work when its view detaches. */
export function useOfficeClient(organisationId?: string, onUnauthorized?: () => void): OfficeClient {
  const client = useMemo(() => createOfficeClient({ ...(organisationId ? { organisationId } : {}), ...(onUnauthorized ? { onUnauthorized } : {}) }), [organisationId, onUnauthorized]);
  const attached = useRef<OfficeClient | null>(null);
  useEffect(() => {
    attached.current = client;
    return () => {
      attached.current = null;
      client.cancelPending();
      // StrictMode reattaches the same resource before this microtask; a real
      // unmount or agency change permanently closes the detached transport.
      queueMicrotask(() => { if (attached.current !== client) client.dispose(); });
    };
  }, [client]);
  return client;
}
