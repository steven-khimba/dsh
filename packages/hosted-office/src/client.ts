export const gateway = () => process.env.OFFICE_GATEWAY ?? 'http://office.internal';
export async function rpc<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(new URL(path, gateway()), {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error(`Office storage request failed (${response.status}); your task has been stopped to protect saved work.`);
  return response.json() as Promise<T>;
}
