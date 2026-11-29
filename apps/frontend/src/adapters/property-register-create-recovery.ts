import type { JsonRecord } from "./property-client.js";

export const PROPERTY_REGISTER_CREATE_RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const prefix = "dsh.property-register.create.v1.";
const digestPattern = /^[0-9a-f]{64}$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const recoverableOperations = new Set(["prospect.save", "valuation.case.create"]);

export interface PropertyRegisterCreateIdentity {
  readonly userId: string;
  readonly organisationId: string;
  readonly operation: "prospect.save" | "valuation.case.create";
}

export interface PropertyRegisterCreateReceipt {
  readonly version: 1;
  readonly identity: PropertyRegisterCreateIdentity;
  readonly key: string;
  readonly digest: string;
  readonly firstSentAt: number;
  readonly observedAt: number;
  readonly expired?: true;
}

export type PropertyRegisterCreateInspection =
  | { readonly state: "none" }
  | { readonly state: "retryable"; readonly receipt: PropertyRegisterCreateReceipt }
  | { readonly state: "review"; readonly reason: "clock" | "expired" | "invalid"; readonly receipt?: PropertyRegisterCreateReceipt };

export interface PropertyRegisterCreateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class PropertyRegisterCreateRecoveryError extends Error {
  constructor(readonly code: "different_input" | "review" | "storage", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PropertyRegisterCreateRecoveryError";
  }
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function validIdentity(value: unknown): PropertyRegisterCreateIdentity | undefined {
  const item = object(value);
  if (!item || typeof item["userId"] !== "string" || !item["userId"]
    || typeof item["organisationId"] !== "string" || !item["organisationId"]
    || typeof item["operation"] !== "string" || !recoverableOperations.has(item["operation"])) return undefined;
  return item["operation"] === "prospect.save" || item["operation"] === "valuation.case.create"
    ? { userId: item["userId"], organisationId: item["organisationId"], operation: item["operation"] }
    : undefined;
}

function validReceipt(value: unknown): PropertyRegisterCreateReceipt | undefined {
  const item = object(value), identity = validIdentity(item?.["identity"]);
  if (!item || item["version"] !== 1 || !identity
    || typeof item["key"] !== "string" || !item["key"].startsWith(`${identity.operation}:`) || !uuidPattern.test(item["key"].slice(identity.operation.length + 1))
    || typeof item["digest"] !== "string" || !digestPattern.test(item["digest"])
    || typeof item["firstSentAt"] !== "number" || !Number.isFinite(item["firstSentAt"]) || item["firstSentAt"] < 0
    || typeof item["observedAt"] !== "number" || !Number.isFinite(item["observedAt"]) || item["observedAt"] < item["firstSentAt"]
    || item["expired"] !== undefined && item["expired"] !== true) return undefined;
  return {
    version: 1, identity, key: item["key"], digest: item["digest"],
    firstSentAt: item["firstSentAt"], observedAt: item["observedAt"],
    ...(item["expired"] === true ? { expired: true as const } : {}),
  };
}

const sameIdentity = (left: PropertyRegisterCreateIdentity, right: PropertyRegisterCreateIdentity) =>
  left.userId === right.userId && left.organisationId === right.organisationId && left.operation === right.operation;

const storageKey = (identity: PropertyRegisterCreateIdentity) =>
  `${prefix}${encodeURIComponent(identity.userId)}.${encodeURIComponent(identity.organisationId)}.${encodeURIComponent(identity.operation)}`;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const item = object(value);
  if (!item) throw new Error("The property register request cannot be fingerprinted.");
  return `{${Object.keys(item).filter(key => item[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(item[key])}`).join(",")}}`;
}

async function inputDigest(input: JsonRecord): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

const storageFailure = (action: string, cause: unknown) => new PropertyRegisterCreateRecoveryError(
  "storage", `This tab cannot ${action} the saved CRM create retry.`, { cause },
);

/**
 * Retains only an opaque digest and idempotency key for one tab-scoped CRM
 * create. Form values remain in the form and are never written to storage.
 */
export function createPropertyRegisterCreateRecovery(identity: PropertyRegisterCreateIdentity, options: {
  readonly storage?: PropertyRegisterCreateStorage;
  readonly now?: () => number;
  readonly randomUUID?: () => string;
} = {}) {
  if (!validIdentity(identity)) throw new Error("A complete property register recovery identity is required.");
  const storage = options.storage ?? sessionStorage;
  const now = options.now ?? (() => Date.now());
  const randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  const key = storageKey(identity);
  const raw = () => {
    try { return storage.getItem(key); }
    catch (error) { throw storageFailure("read", error); }
  };
  const write = (receipt: PropertyRegisterCreateReceipt) => {
    try { storage.setItem(key, JSON.stringify(receipt)); }
    catch (error) { throw storageFailure("save", error); }
  };
  const remove = () => {
    try { storage.removeItem(key); }
    catch (error) { throw storageFailure("clear", error); }
  };
  const inspect = (): PropertyRegisterCreateInspection => {
    const saved = raw();
    if (saved === null) return { state: "none" };
    let parsed: unknown;
    try { parsed = JSON.parse(saved) as unknown; }
    catch { return { state: "review", reason: "invalid" }; }
    const receipt = validReceipt(parsed);
    if (!receipt || !sameIdentity(receipt.identity, identity)) return { state: "review", reason: "invalid" };
    const current = now();
    if (receipt.expired === true) return { state: "review", reason: "expired", receipt };
    if (!Number.isFinite(current) || current < receipt.firstSentAt || current < receipt.observedAt)
      return { state: "review", reason: "clock", receipt };
    if (current - receipt.firstSentAt >= PROPERTY_REGISTER_CREATE_RECOVERY_WINDOW_MS) {
      const expired = { ...receipt, observedAt: current, expired: true as const };
      write(expired);
      return { state: "review", reason: "expired", receipt: expired };
    }
    const observed = { ...receipt, observedAt: current };
    write(observed);
    return { state: "retryable", receipt: observed };
  };
  return {
    inspect,
    async reserve(input: JsonRecord): Promise<PropertyRegisterCreateReceipt> {
      const digest = await inputDigest(input);
      const current = inspect();
      if (current.state === "review") throw new PropertyRegisterCreateRecoveryError(
        "review", "An earlier CRM create request needs review. Check the register before clearing its saved retry.",
      );
      if (current.state === "retryable") {
        if (current.receipt.digest !== digest) throw new PropertyRegisterCreateRecoveryError(
          "different_input", "An earlier CRM create request may already have succeeded. Restore its exact details or check the register before starting a different request.",
        );
        return current.receipt;
      }
      const timestamp = now(), requestId = randomUUID();
      if (!Number.isFinite(timestamp) || timestamp < 0) throw new PropertyRegisterCreateRecoveryError(
        "review", "The browser clock cannot safely start this CRM create request.",
      );
      if (!uuidPattern.test(requestId)) throw new Error("The browser could not create a valid CRM request identifier.");
      const receipt: PropertyRegisterCreateReceipt = {
        version: 1, identity: { ...identity }, key: `${identity.operation}:${requestId}`,
        digest, firstSentAt: timestamp, observedAt: timestamp,
      };
      write(receipt);
      return receipt;
    },
    confirm(requestKey: string): void {
      const saved = raw();
      let parsed: unknown;
      try { parsed = saved === null ? undefined : JSON.parse(saved) as unknown; }
      catch { parsed = undefined; }
      const receipt = validReceipt(parsed);
      if (!receipt || !sameIdentity(receipt.identity, identity) || receipt.key !== requestKey) throw new PropertyRegisterCreateRecoveryError(
        "review", "The CRM response did not match this tab's saved create retry.",
      );
      remove();
    },
    discard(): void { remove(); },
  };
}
