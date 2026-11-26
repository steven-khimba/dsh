import { z } from 'zod';

export const MAX_DAILY_ADMISSIONS = 40;

type LiveVoiceBudgetStorage = { transaction<T>(operation: (tx: {
  get<TValue>(key: string): Promise<TValue | undefined>; put(key: string, value: unknown): Promise<void>;
}) => Promise<T>): Promise<T> };

/** Reserves a pilot admission in a single UTC-day record. */
export function reserveLiveVoiceAdmission(storage: LiveVoiceBudgetStorage, timestamp = Date.now()): Promise<boolean> {
  const day = new Date(timestamp).toISOString().slice(0, 10);
  return storage.transaction(async tx => {
    const value = z.object({ day: z.string(), admissions: z.number().int().nonnegative() }).safeParse(
      await tx.get<unknown>('liveVoiceBudget'),
    ).data;
    const admissions = value?.day === day ? value.admissions : 0;
    if (admissions >= MAX_DAILY_ADMISSIONS) return false;
    await tx.put('liveVoiceBudget', { day, admissions: admissions + 1 });
    return true;
  });
}
