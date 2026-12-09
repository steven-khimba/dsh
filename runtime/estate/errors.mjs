/** Permanent job failure: callers and tests assert `.permanent` and `.status`.
 * @param {string} message @param {number} [status] */
export function permanent(message, status = 422) { return Object.assign(new Error(message), { status, permanent: true }); }
