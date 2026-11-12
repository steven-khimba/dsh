import type { JsonRecord } from "../../adapters/property-client.js";

export const errorMessage = (error: unknown): string =>
  error instanceof Error
    ? error.message
    : "The request could not be completed.";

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

export function Status({
  message,
  error = false,
}: {
  readonly message: string;
  readonly error?: boolean;
}) {
  return (
    <p
      className={
        error ? "property-status property-status--error" : "property-status"
      }
      role={error ? "alert" : "status"}
    >
      {message}
    </p>
  );
}
