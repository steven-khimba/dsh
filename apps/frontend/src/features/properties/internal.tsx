import type { JsonRecord } from "../../adapters/property-client.js";
import { errorMessage as sharedErrorMessage, StatusNotice } from "../../shared/Status.js";

export const errorMessage = (error: unknown): string =>
  sharedErrorMessage(error, "The request could not be completed.");

export const idempotencyKey = (scope: string): string =>
  `${scope}:${crypto.randomUUID()}`;

export const stringValue = (record: JsonRecord, key: string): string =>
  typeof record[key] === "string" ? record[key] : "";

export const formText = (data: FormData, name: string): string => {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
};

export const jsonRecord = (value: unknown): JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};

/** Shared EUR formatter for property money values. */
export const eurFormatter = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

/** Format an integer cent amount as EUR, with thousands grouping. */
export function formatEurCents(cents: number): string {
  return eurFormatter.format(cents / 100);
}

/**
 * Canonical euro-to-cents parser: at most 12 integer digits and two decimals,
 * always a safe integer. Negative amounts are rejected unless explicitly allowed
 * (LedgerSetup opening balances may be negative).
 */
export function cents(
  input: string,
  options: { readonly allowNegative?: boolean; readonly message?: string } = {},
): number {
  const parsed = /^(-?)(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(input);
  if (!parsed || (parsed[1] === "-" && options.allowNegative !== true)) {
    throw new RangeError(options.message ?? "Enter an amount in euros and cents.");
  }
  const amount = Number(parsed[2]) * 100 + Number((parsed[3] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(amount)) {
    throw new RangeError(options.message ?? "Enter an amount in euros and cents.");
  }
  return parsed[1] === "-" ? -amount : amount;
}

export function Status({
  message,
  error = false,
}: {
  readonly message: string;
  readonly error?: boolean;
}) {
  return (
    <StatusNotice
      error={error}
      className={error ? "property-status property-status--error" : "property-status"}
    >
      {message}
    </StatusNotice>
  );
}
