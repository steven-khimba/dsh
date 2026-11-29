import { describe, expect, it } from "vitest";
import {
  createPropertyRegisterCreateRecovery,
  PROPERTY_REGISTER_CREATE_RECOVERY_WINDOW_MS,
  type PropertyRegisterCreateRecoveryError, type PropertyRegisterCreateStorage,
} from "../apps/frontend/src/adapters/property-register-create-recovery.js";

class MemoryStorage implements PropertyRegisterCreateStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

const identity = { userId: "user-proof", organisationId: "org-proof", operation: "prospect.save" as const };
const firstId = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const input = {
  mode: "create", sourceChannel: "telephone",
  submittedContact: { displayName: "Sensitive Person", email: "private@example.test" },
  submittedProperty: { address: "1 Private Road", eircode: "D01 F5P2" },
};

describe("property register create recovery", () => {
  it("reuses the exact CRM key after remount without storing raw form values", async () => {
    const storage = new MemoryStorage();
    const first = createPropertyRegisterCreateRecovery(identity, {
      storage, now: () => 1_000, randomUUID: () => firstId,
    });
    const reserved = await first.reserve(input);
    const stored = [...storage.values.values()].join("\n");
    expect(stored).not.toContain("Sensitive Person");
    expect(stored).not.toContain("private@example.test");
    expect(stored).not.toContain("1 Private Road");
    expect(stored).not.toContain("D01 F5P2");

    const remounted = createPropertyRegisterCreateRecovery(identity, {
      storage, now: () => 2_000, randomUUID: () => secondId,
    });
    const retry = await remounted.reserve({
      submittedProperty: { eircode: "D01 F5P2", address: "1 Private Road" },
      submittedContact: { email: "private@example.test", displayName: "Sensitive Person" },
      sourceChannel: "telephone", mode: "create",
    });
    expect(retry.key).toBe(reserved.key);
    expect(retry.key).toBe(`prospect.save:${firstId}`);
    remounted.confirm(retry.key);
    expect(remounted.inspect()).toEqual({ state: "none" });
  });

  it("blocks changed input until the user explicitly discards the saved retry", async () => {
    const storage = new MemoryStorage();
    const first = createPropertyRegisterCreateRecovery(identity, {
      storage, now: () => 1_000, randomUUID: () => firstId,
    });
    const reserved = await first.reserve(input);
    const remounted = createPropertyRegisterCreateRecovery(identity, {
      storage, now: () => 2_000, randomUUID: () => secondId,
    });

    await expect(remounted.reserve({ ...input, sourceChannel: "walk_in" })).rejects.toMatchObject({
      name: "PropertyRegisterCreateRecoveryError", code: "different_input",
    } satisfies Partial<PropertyRegisterCreateRecoveryError>);
    expect(remounted.inspect()).toMatchObject({ state: "retryable", receipt: { key: reserved.key } });

    remounted.discard();
    const replacement = await remounted.reserve({ ...input, sourceChannel: "walk_in" });
    expect(replacement.key).toBe(`prospect.save:${secondId}`);
    expect(replacement.key).not.toBe(reserved.key);
  });

  it("fails closed for expired, rolled-back-clock and corrupt receipts", async () => {
    const storage = new MemoryStorage();
    let current = 1_000;
    const recovery = createPropertyRegisterCreateRecovery(identity, {
      storage, now: () => current, randomUUID: () => firstId,
    });
    await recovery.reserve(input);

    current = 999;
    expect(recovery.inspect()).toMatchObject({ state: "review", reason: "clock" });
    await expect(recovery.reserve(input)).rejects.toMatchObject({ code: "review" });

    current = 1_000 + PROPERTY_REGISTER_CREATE_RECOVERY_WINDOW_MS;
    expect(recovery.inspect()).toMatchObject({ state: "review", reason: "expired" });
    await expect(recovery.reserve(input)).rejects.toMatchObject({ code: "review" });

    const storedKey = [...storage.values.keys()][0];
    expect(storedKey).toBeDefined();
    storage.setItem(storedKey!, "not-json");
    expect(recovery.inspect()).toEqual({ state: "review", reason: "invalid" });
    await expect(recovery.reserve(input)).rejects.toMatchObject({ code: "review" });
  });

  it("isolates receipts by user, organisation and supported create operation", async () => {
    const storage = new MemoryStorage();
    const prospect = createPropertyRegisterCreateRecovery(identity, {
      storage, now: () => 1_000, randomUUID: () => firstId,
    });
    await prospect.reserve(input);
    const valuation = createPropertyRegisterCreateRecovery({
      ...identity, operation: "valuation.case.create",
    }, { storage, now: () => 1_000, randomUUID: () => secondId });
    expect(valuation.inspect()).toEqual({ state: "none" });
    expect((await valuation.reserve({ clientPartyId: "person-1", purpose: "Sale" })).key)
      .toBe(`valuation.case.create:${secondId}`);
    expect(storage.values.size).toBe(2);
  });
});
