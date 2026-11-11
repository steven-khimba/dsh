const prefix = 'dsh-estate-operation:';
const pending = new Map();
const maxAge = 24 * 60 * 60 * 1000;

export async function estateOperation(identity, action, content, request) {
  const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([identity, action, content])));
  const key = prefix + Array.from(new Uint8Array(fingerprint), byte => byte.toString(16).padStart(2, '0')).join('');
  let operation = pending.get(key);
  if (!operation) {
    try {
      const previous = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (previous?.id && Date.now() - previous.at < maxAge) operation = previous;
    } catch { /* In-memory recovery remains available. */ }
  }
  if (!operation) operation = { id: crypto.randomUUID(), at: Date.now() };
  pending.set(key, operation);
  try { sessionStorage.setItem(key, JSON.stringify(operation)); }
  catch { /* Browser storage may be disabled. */ }
  const result = await request(operation.id);
  pending.delete(key);
  try { sessionStorage.removeItem(key); }
  catch { /* No browser copy to remove. */ }
  return result;
}
