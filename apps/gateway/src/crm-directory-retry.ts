export function transientDirectoryFailure(error: unknown): boolean {
  if (!(error instanceof Error) || !error.message.startsWith('D1_ERROR:')) return false;
  const cause = error.cause instanceof Error ? error.cause.message : '';
  return /overloaded|too many requests queued|queued for too long|network connection lost|replica disconnected|transient issue|caused object to be reset|reset because its code was updated/iu.test(`${error.message} ${cause}`);
}

export async function readDirectory<T>(query: () => Promise<T>, onAttempt?: () => void): Promise<T> {
  // Keep late retries spaced while an overloaded primary drains queued reads.
  for (const delay of [50, 150, 450, 1350, 4050, 5000, 5000]) {
    try {
      onAttempt?.();
      return await query();
    } catch (error) {
      if (!transientDirectoryFailure(error)) throw error;
      await new Promise(resolve => { setTimeout(resolve, delay + Math.random() * delay); });
    }
  }
  onAttempt?.();
  return query();
}
