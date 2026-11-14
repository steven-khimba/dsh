const keyId = /^[A-Za-z0-9_-]{1,32}$/;
const unpaddedBase64Url = /^[A-Za-z0-9_-]+$/;

/** @param {unknown} value */
function decodeBase64Url(value) {
  if (typeof value !== 'string' || !unpaddedBase64Url.test(value)) throw new Error('Invalid encryption key configuration');
  const padding = '='.repeat((4 - value.length % 4) % 4);
  let decoded;
  try {
    decoded = atob(value.replaceAll('-', '+').replaceAll('_', '/') + padding);
  } catch {
    throw new Error('Invalid encryption key configuration');
  }
  return Uint8Array.from(decoded, character => character.charCodeAt(0));
}

/** @param {string} value */
export function parseEncryptionKeyRing(value) {
  let keys;
  try {
    keys = JSON.parse(value);
  } catch {
    throw new Error('TOKEN_ENCRYPTION_KEYS must be a valid JSON key ring');
  }
  if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) {
    throw new Error('TOKEN_ENCRYPTION_KEYS must contain at least one encryption key');
  }
  for (const [id, key] of Object.entries(keys)) {
    if (!keyId.test(id) || typeof key !== 'string' || decodeBase64Url(key).length !== 32) {
      throw new Error('TOKEN_ENCRYPTION_KEYS must contain named 32-byte unpadded base64url AES keys');
    }
  }
  return keys;
}
