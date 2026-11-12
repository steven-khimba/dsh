/** Build the deliberately narrow header set accepted by internal CRM forwarding. */
export function forwardedCrmHeaders(request: Request, initial?: HeadersInit): Headers {
  const headers = new Headers(initial);
  for (const name of ['content-type', 'accept']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}
