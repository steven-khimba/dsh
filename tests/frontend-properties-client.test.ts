import { describe, expect, it, vi } from "vitest";
import type { OfficeClient } from "../apps/frontend/src/adapters/office-client.js";
import { createPropertyClient } from "../apps/frontend/src/adapters/property-client.js";

const property = {
  id: "property-1",
  revision: 3,
  title: "1 Main Street",
  address: "1 Main Street, Dublin",
  category: "residential",
  subtype: "house",
  bedrooms: 3,
  bathrooms: 2,
  priceDisplay: "€500,000",
  marketingType: "sale",
  status: "for_sale",
  buildingAreaSquareMetres: 120,
  landAreaSquareMetres: null,
  primaryImageUrl: null,
  sourceUrl: null,
  archivedAt: null,
  archiveBlockedReason: null,
  editor: {
    internalReference: "REF-1",
    address: {
      lines: ["1 Main Street"],
      localityOrTownland: null,
      townOrCity: "Dublin",
      countyOrRegion: "Dublin",
      postalCode: null,
      countryCode: "IE",
    },
    description: "Description",
    saleMethod: "private_treaty",
    priceOverridden: false,
    saleMethodOverridden: false,
    sourceMapLocation: null,
    publicMapLocation: null,
    instruction: null,
  },
};

const instructionSummary = {
  id: "instruction-1",
  revision: 2,
  serviceType: "sale",
  status: "draft",
  priceDisplay: null,
  saleMethod: "private_treaty",
  branchLabel: null,
  startDate: null,
  endDate: null,
  assignedAgentId: "user-1",
  rentFrequency: null,
  updatedAt: "2026-11-12T12:00:00.000Z",
};

const fullInstruction = {
  id: "instruction-1",
  kind: "instruction",
  revision: 2,
  archivedAt: null,
  data: {
    propertyId: "property-1",
    serviceType: "sale",
    status: "draft",
    saleMethod: "private_treaty",
    branchLabel: null,
    startDate: null,
    rentFrequency: null,
    priceHistory: [{ amountCents: 50_000_000, qualifier: "Guide" }],
    clientPartyIds: ["client-1"],
    authorisedRepresentativePartyIds: ["representative-1"],
  },
};

function office(response: unknown) {
  const request = vi
    .fn<(path: string, init?: RequestInit) => Promise<unknown>>()
    .mockResolvedValue(response);
  const officeClient: OfficeClient = {
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      return (await request(path, init)) as T;
    },
    cancelPending: vi.fn(),
    dispose: vi.fn(),
  };
  return { request, officeClient };
}

describe("frontend property client", () => {
  it("reads property history without creating another property data source", async () => {
    const { request, officeClient } = office({ result: { events: [{
      id: "history-1", source: "history", action: "updated", kind: "property", recordId: "property-1",
      actor: "staff-1", at: "2026-11-14T09:30:00.000Z", details: { fromRevision: 2, toRevision: 3 },
    }], next: null } });
    await expect(createPropertyClient(officeClient).history("property-1")).resolves.toMatchObject({
      items: [{ id: "history-1", kind: "property", recordId: "property-1" }], next: null,
    });
    expect(request.mock.calls[0]?.[0]).toBe("/api/crm/operations/record.history");
  });

  it("uses the existing catalogue operation and validates its result", async () => {
    const { request, officeClient } = office({
      result: {
        properties: [property],
        next: "cursor-2",
        marketingProperties: [{ id: "retired-local-master" }],
      },
    });
    const client = createPropertyClient(officeClient);
    await expect(
      client.list({ query: "Main", limit: 24 }),
    ).resolves.toMatchObject({
      properties: [{ id: "property-1", revision: 3, title: "1 Main Street" }],
      next: "cursor-2",
    });
    expect(request).toHaveBeenCalledWith(
      "/api/crm/operations/property.catalogue.list",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ input: { query: "Main", limit: 24 } }),
      }),
    );
  });

  it("requests canonical details with only CRM-supported fields", async () => {
    const projected = {
      ...property,
      editor: {
        ...property.editor,
        sourceVirtualTours: ["https://www.youtube.com/embed/source123"],
        agencyVirtualTours: ["https://www.youtube.com/embed/public456"],
        sourceMapLocation: { latitude: 53.3498, longitude: -6.2603 },
        publicMapLocation: {
          latitude: 53.3498,
          longitude: -6.2603,
          precision: "approximate",
        },
        instruction: {
          id: "instruction-1",
          revision: 2,
          amountCents: 50_000_000,
          qualifier: "Guide",
          rentFrequency: null,
          websiteEnabled: false,
        },
      },
    };
    const { request, officeClient } = office({ result: { property: projected } });
    const client = createPropertyClient(officeClient);
    await expect(client.get("property-1")).resolves.toMatchObject({
      id: "property-1",
      revision: 3,
      editor: {
        sourceVirtualTours: ["https://www.youtube.com/embed/source123"],
        agencyVirtualTours: ["https://www.youtube.com/embed/public456"],
        sourceMapLocation: { latitude: 53.3498, longitude: -6.2603 },
        publicMapLocation: {
          latitude: 53.3498,
          longitude: -6.2603,
          precision: "approximate",
        },
        instruction: {
          id: "instruction-1",
          amountCents: 50_000_000,
          qualifier: "Guide",
          websiteEnabled: false,
        },
      },
    });
    expect(request).toHaveBeenCalledWith(
      "/api/crm/operations/property.catalogue.get",
      expect.objectContaining({
        body: JSON.stringify({
          input: {
            id: "property-1",
            includeArchivedPhotos: true,
            includeEditor: true,
          },
        }),
      }),
    );
  });

  it("fails closed on malformed virtual-tour evidence", async () => {
    const { officeClient } = office({
      result: {
        property: {
          ...property,
          editor: {
            ...property.editor,
            sourceVirtualTours: ["http://example.com/tour"],
          },
        },
      },
    });
    await expect(
      createPropertyClient(officeClient).get("property-1"),
    ).rejects.toThrow("invalid source virtual tours");
  });

  it("fails closed when the CRM returns a non-canonical public tour", async () => {
    const { officeClient } = office({
      result: {
        property: {
          ...property,
          editor: {
            ...property.editor,
            agencyVirtualTours: [
              "https://www.youtube.com/embed/public456?rel=0",
            ],
          },
        },
      },
    });
    await expect(
      createPropertyClient(officeClient).get("property-1"),
    ).rejects.toThrow("invalid public virtual tours");
  });

  it.each([
    {
      sourceMapLocation: { latitude: 91, longitude: -6.2 },
      publicMapLocation: null,
      error: "invalid source map latitude",
    },
    {
      sourceMapLocation: { latitude: 53.3, longitude: -181 },
      publicMapLocation: null,
      error: "invalid source map longitude",
    },
    {
      sourceMapLocation: { latitude: 53.3, longitude: -6.2 },
      publicMapLocation: {
        latitude: 53.3,
        longitude: -6.2,
        precision: "neighbourhood",
      },
      error: "invalid public map precision",
    },
  ])("fails closed on malformed map evidence", async (example) => {
    const { error, ...mapEvidence } = example;
    const { officeClient } = office({
      result: {
        property: {
          ...property,
          editor: { ...property.editor, ...mapEvidence },
        },
      },
    });
    await expect(
      createPropertyClient(officeClient).get("property-1"),
    ).rejects.toThrow(error);
  });

  it("rejects a public pin that no longer matches the canonical source", async () => {
    const { officeClient } = office({
      result: {
        property: {
          ...property,
          editor: {
            ...property.editor,
            sourceMapLocation: { latitude: 53.3, longitude: -6.2 },
            publicMapLocation: {
              latitude: 53.301,
              longitude: -6.2,
              precision: "exact",
            },
          },
        },
      },
    });
    await expect(
      createPropertyClient(officeClient).get("property-1"),
    ).rejects.toThrow("does not match its canonical source");
  });

  it("fails closed on a malformed catalogue instead of showing empty data", async () => {
    const { officeClient } = office({ result: { properties: "invalid" } });
    await expect(
      createPropertyClient(officeClient).list({ limit: 24 }),
    ).rejects.toThrow("invalid property catalogue");
  });

  it("keeps mutation idempotency and CAS input in the operation envelope", async () => {
    const { request, officeClient } = office({ result: { property } });
    const client = createPropertyClient(officeClient);
    await client.mutate(
      "property.catalogue.edit",
      {
        id: "property-1",
        expectedRevision: 3,
        changes: { title: "Updated" },
      },
      "property-edit:fixed-key",
    );
    expect(request).toHaveBeenCalledWith(
      "/api/crm/operations/property.catalogue.edit",
      expect.objectContaining({
        body: JSON.stringify({
          input: {
            id: "property-1",
            expectedRevision: 3,
            changes: { title: "Updated" },
          },
          idempotencyKey: "property-edit:fixed-key",
        }),
      }),
    );
  });

  it("uses the dedicated human gateway workflow for open-viewing publication", async () => {
    const { request, officeClient } = office({ result: { id: "viewing-1", revision: 5 } });
    const client = createPropertyClient(officeClient);
    const input = { id: "viewing-1", expectedRevision: 4, published: true, confirmedOpenToPublic: true };
    await client.setViewingPublication("viewing-1", input, "viewing-publication-1");
    expect(request).toHaveBeenCalledWith(
      "/api/crm/viewings/viewing-1/publication",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ input, idempotencyKey: "viewing-publication-1" }),
      }),
    );
    const unpublish = { id: "viewing-1", expectedRevision: 5, published: false };
    await client.setViewingPublication("viewing-1", unpublish, "viewing-publication-2");
    expect(request).toHaveBeenLastCalledWith(
      "/api/crm/viewings/viewing-1/publication",
      expect.objectContaining({
        body: JSON.stringify({ input: unpublish, idempotencyKey: "viewing-publication-2" }),
      }),
    );
  });

  it("rejects malformed operation envelopes instead of treating them as empty data", async () => {
    const { officeClient } = office({ properties: [property] });
    const client = createPropertyClient(officeClient);
    await expect(client.list({ limit: 24 })).rejects.toThrow(
      "invalid operation response",
    );
  });

  it("loads property work first and validates selected instruction details lazily", async () => {
    const { request, officeClient } = office(undefined);
    request.mockImplementation(async (path) => {
      if (path.endsWith("property.work.get"))
        return {
          result: {
            property,
            instructions: [instructionSummary],
            selectedInstruction: instructionSummary,
            counts: { tasks: 2 },
          },
        };
      return { result: fullInstruction };
    });
    const client = createPropertyClient(officeClient);
    const work = await client.getWork("property-1", "instruction-1");
    expect(work).toMatchObject({
      selectedInstruction: {
        id: "instruction-1",
      },
      counts: { tasks: 2 },
    });
    expect(request).toHaveBeenCalledWith(
      "/api/crm/operations/property.work.get",
      expect.objectContaining({
        body: JSON.stringify({
          input: { propertyId: "property-1", instructionId: "instruction-1" },
        }),
      }),
    );
    expect(
      request.mock.calls.some(([path]) => path.endsWith("instruction.get")),
    ).toBe(false);
    await expect(
      client.loadSelectedInstruction(
        "property-1",
        work.selectedInstruction!,
      ),
    ).resolves.toMatchObject({
      id: "instruction-1",
      amountCents: 50_000_000,
      data: {
        clientPartyIds: ["client-1"],
        authorisedRepresentativePartyIds: ["representative-1"],
      },
    });
    expect(request).toHaveBeenCalledWith(
      "/api/crm/operations/instruction.get",
      expect.objectContaining({
        body: JSON.stringify({
          input: { id: "instruction-1" },
        }),
      }),
    );
  });

  it("rejects selected instruction hydration when its revision changes", async () => {
    const { request, officeClient } = office(undefined);
    request.mockImplementation(async (path) =>
      path.endsWith("property.work.get")
        ? {
            result: {
              property,
              instructions: [instructionSummary],
              selectedInstruction: instructionSummary,
              counts: {},
            },
          }
        : { result: { ...fullInstruction, revision: 3 } },
    );
    const client = createPropertyClient(officeClient);
    const work = await client.getWork("property-1", "instruction-1");
    await expect(
      client.loadSelectedInstruction(
        "property-1",
        work.selectedInstruction!,
      ),
    ).rejects.toThrow("invalid selected instruction");
  });

  it("consumes a bounded speculative work read instead of requesting it twice", async () => {
    const { request, officeClient } = office({
      result: {
        property,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      },
    });
    const client = createPropertyClient(officeClient);
    client.prefetch("property-1", true);
    await expect(client.getWork("property-1")).resolves.toMatchObject({
      property: { id: "property-1" },
    });
    expect(
      request.mock.calls.filter(([path]) => path.endsWith("property.work.get")),
    ).toHaveLength(1);
  });

  it("shares an exact in-flight property read but never caches a completed normal read", async () => {
    const { request, officeClient } = office(undefined);
    let release: ((value: unknown) => void) | undefined;
    request.mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          release = resolve;
        }),
    );
    const client = createPropertyClient(officeClient);
    client.prefetch("property-1", true);
    const first = client.getWork("property-1");
    const second = client.getWork("property-1");
    expect(request).toHaveBeenCalledTimes(1);
    release?.({
      result: {
        property,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      },
    });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);

    request.mockResolvedValue({
      result: {
        property,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      },
    });
    await client.getWork("property-1");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("expires speculative work and invalidates it before a write", async () => {
    const { request, officeClient } = office({
      result: {
        property,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      },
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const client = createPropertyClient(officeClient);
    client.prefetch("property-1", true);
    now.mockReturnValue(16_001);
    await client.getWork("property-1");
    expect(
      request.mock.calls.filter(([path]) => path.endsWith("property.work.get")),
    ).toHaveLength(2);

    client.prefetch("property-1", true);
    await client.mutate("property.catalogue.edit", {
      id: "property-1",
      expectedRevision: 3,
      changes: { title: "Updated" },
    });
    await client.getWork("property-1");
    expect(
      request.mock.calls.filter(([path]) => path.endsWith("property.work.get")),
    ).toHaveLength(4);
    now.mockRestore();
  });

  it("rejects work returned for another property", async () => {
    const { officeClient } = office({
      result: {
        property: { ...property, id: "property-2" },
        instructions: [],
        selectedInstruction: null,
        counts: {},
      },
    });
    await expect(
      createPropertyClient(officeClient).getWork("property-1"),
    ).rejects.toThrow("different record");
  });

  it("rejects an editor instruction that omits projected price fields", async () => {
    const { officeClient } = office({
      result: {
        property: {
          ...property,
          editor: {
            ...property.editor,
            instruction: {
              id: "instruction-1",
              revision: 2,
              qualifier: null,
              rentFrequency: null,
            },
          },
        },
      },
    });
    await expect(
      createPropertyClient(officeClient).get("property-1"),
    ).rejects.toThrow("invalid instruction editor");
  });

  it("uses distinct private-draft resources for each instruction", async () => {
    const baseRevision = "p:7:i:13:instruction-1:r:4";
    const { request, officeClient } = office({
      draft: { data: {}, baseRevision, revision: "draft-1" },
    });
    const controller = createPropertyClient(officeClient).draft({
      userId: "user-1",
      organisationId: "org-1",
      propertyId: "property-1",
      instructionId: "instruction-1",
      baseRevision,
      onStatus: vi.fn(),
    });
    await controller.restore();
    controller.dispose();
    const id = "property-details:instruction:instruction-1";
    expect(request).toHaveBeenCalledWith(
      `/api/drafts/${encodeURIComponent(id)}`,
      expect.any(Object),
    );
  });

  it("uses the property resource for property-wide drafts", async () => {
    const { request, officeClient } = office({
      draft: { data: {}, baseRevision: "p:7", revision: "draft-1" },
    });
    const controller = createPropertyClient(officeClient).draft({
      userId: "user-1",
      organisationId: "org-1",
      propertyId: "property-1",
      baseRevision: "p:7",
      onStatus: vi.fn(),
    });
    await controller.restore();
    controller.dispose();
    expect(request).toHaveBeenCalledWith(
      "/api/drafts/property-details%3Aproperty-1",
      expect.any(Object),
    );
  });

  it("keeps the longest supported instruction draft identifier gateway-safe", async () => {
    const instructionId = "x".repeat(128);
    const { request, officeClient } = office({
      draft: { data: {}, baseRevision: "revision", revision: "draft-1" },
    });
    const controller = createPropertyClient(officeClient).draft({
      userId: "user-1",
      organisationId: "org-1",
      propertyId: "property-1",
      instructionId,
      baseRevision: "revision",
      onStatus: vi.fn(),
    });
    await controller.restore();
    controller.dispose();
    const path = request.mock.calls[0]?.[0] ?? "";
    const id = decodeURIComponent(path.slice("/api/drafts/".length));
    expect(id).toMatch(/^[a-zA-Z0-9_.:-]+$/u);
    expect(id.length).toBeLessThanOrEqual(200);
  });

  it("uses the property-scoped brochure route with an idempotency envelope", async () => {
    const { request, officeClient } = office({ result: { id: "brochure-1" } });
    const client = createPropertyClient(officeClient);
    await client.createBrochure(
      "property-1",
      { expectedPropertyRevision: 3 },
      "brochure:create-1",
    );
    expect(request).toHaveBeenCalledWith(
      "/api/crm/properties/property-1/brochures",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          input: { expectedPropertyRevision: 3 },
          idempotencyKey: "brochure:create-1",
        }),
      }),
    );
  });

  it("keeps exact review confirmations on their property-scoped routes", async () => {
    const { request, officeClient } = office({ result: { revision: 4 } });
    const client = createPropertyClient(officeClient);
    await client.berReview(
      "property-1",
      "ber-1",
      {
        propertyId: "property-1",
        expectedPropertyRevision: 3,
        id: "ber-1",
        expectedRevision: 2,
      },
      "ber-review:fixed",
    );
    expect(request).toHaveBeenCalledWith(
      "/api/crm/properties/property-1/bers/ber-1/review",
      expect.objectContaining({
        body: JSON.stringify({
          input: {
            propertyId: "property-1",
            expectedPropertyRevision: 3,
            id: "ber-1",
            expectedRevision: 2,
          },
          idempotencyKey: "ber-review:fixed",
        }),
      }),
    );
  });

  it("resolves instruction contacts to names and distinguishing contact details", async () => {
    const { request, officeClient } = office({ result: { record: {
      id: "client-1",
      kind: "person",
      revision: 2,
      name: "Alex Murphy",
      data: {
        displayName: "Alex Murphy",
        emails: [{ value: "alex@example.test", preferred: true }],
      },
    } } });

    await expect(createPropertyClient(officeClient).resolveParties(["client-1"])).resolves.toEqual([
      { id: "client-1", name: "Alex Murphy", detail: "person · alex@example.test" },
    ]);
    expect(request).toHaveBeenCalledWith(
      "/api/crm/operations/party.detail.get",
      expect.objectContaining({ body: JSON.stringify({ input: { id: "client-1" } }) }),
    );
  });

  it("resolves every valid instruction contact in bounded request batches", async () => {
    let active = 0;
    let maximumActive = 0;
    const request = vi.fn(async (_path: string, init?: RequestInit): Promise<unknown> => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      const body = JSON.parse(String(init?.body)) as { readonly input: { readonly id: string } };
      await Promise.resolve();
      active -= 1;
      return { result: { record: {
        id: body.input.id,
        kind: "person",
        revision: 1,
        name: `Client ${body.input.id}`,
        data: { displayName: `Client ${body.input.id}` },
      } } };
    });
    const officeClient: OfficeClient = {
      async request<T>(path: string, init?: RequestInit): Promise<T> {
        return await request(path, init) as T;
      },
      cancelPending: vi.fn(),
      dispose: vi.fn(),
    };
    const ids = Array.from({ length: 125 }, (_, index) => `client-${String(index + 1)}`);

    const resolved = await createPropertyClient(officeClient).resolveParties(ids);

    expect(resolved).toHaveLength(ids.length);
    expect(resolved.map((choice) => choice.id)).toEqual(ids);
    expect(maximumActive).toBeLessThanOrEqual(10);
  });
});
