import { afterEach, describe, expect, it, vi } from "vitest";
import { preparePendingCreate } from "../apps/frontend/src/features/properties/pending-create.js";

describe("property create retry envelopes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("retains one exact generated input and key while the user intent is unchanged", () => {
    vi.stubGlobal("crypto", {
      randomUUID: vi
        .fn()
        .mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
        .mockReturnValueOnce("00000000-0000-4000-8000-000000000002"),
    });
    let generated = 0;
    const create = () => ({
      kind: "instruction",
      data: { createdAt: `generated-${String(++generated)}` },
    });
    const intent = { serviceType: "sale", clients: ["person-1"] };

    const first = preparePendingCreate(undefined, "instruction", intent, create);
    const retry = preparePendingCreate(first, "instruction", intent, create);

    expect(retry).toBe(first);
    expect(retry.key).toBe(
      "instruction:00000000-0000-4000-8000-000000000001",
    );
    expect(retry.input).toEqual({
      kind: "instruction",
      data: { createdAt: "generated-1" },
    });
    expect(generated).toBe(1);

    const changed = preparePendingCreate(
      retry,
      "instruction",
      { serviceType: "sale", clients: ["person-2"] },
      create,
    );
    expect(changed).not.toBe(first);
    expect(changed.key).toBe(
      "instruction:00000000-0000-4000-8000-000000000002",
    );
    expect(changed.input).toEqual({
      kind: "instruction",
      data: { createdAt: "generated-2" },
    });
  });
});
