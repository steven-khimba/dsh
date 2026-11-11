/**
 * Classify only protocol-level responses. Transport and parsing failures are ambiguous.
 * @param {string} text
 * @returns {{ disposition: 'accepted' | 'rejected' | 'ambiguous', envelope?: any }}
 */
export function promptResponse(text) {
  let envelope;
  try { envelope = JSON.parse(text); } catch { return { disposition: 'ambiguous' }; }
  if (envelope?.result?.ok === true) return { disposition: 'accepted', envelope };
  if (envelope?.result?.ok === false) return { disposition: 'rejected', envelope };
  return { disposition: 'ambiguous', envelope };
}
