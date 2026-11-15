import { describe, expect, it } from "vitest";
import type { CatalogueProperty } from "../apps/frontend/src/adapters/property-client.js";
import {
  allowedWorkStatusTransitions,
  canLoadPropertySourceMaterials,
  canReviewPropertyMarketing,
  draftInstructionData,
  isExactMarketingReviewRecord,
  isRemovedFromSourceCatalogue,
  latestInstructionPrice,
  needsInstructionMarketingApproval,
  needsPropertyMarketingReview,
  parsePropertyRoute,
  propertyEditorDraftScope,
  propertyEditVersion,
  propertyHash,
  propertyPriceLabel,
  propertyResourceKey,
  propertyStatusLabel,
  propertyWorkEmptyMessage,
  safeHttpsUrl,
  splitIds,
} from "../apps/frontend/src/features/properties/model.js";

describe("frontend property model", () => {
  it("round-trips canonical property and instruction routes", () => {
    const hash = propertyHash(
      "agency-1",
      "property:2",
      "instruction.3",
      "documents",
    );
    expect(hash).toBe(
      "#properties/agency-1/property%3A2/instructions/instruction.3/documents",
    );
    expect(parsePropertyRoute(hash)).toEqual({
      organisationId: "agency-1",
      propertyId: "property:2",
      instructionId: "instruction.3",
      section: "documents",
    });
    expect(parsePropertyRoute("#properties/agency-1/property:2")).toEqual({
      organisationId: "agency-1",
      propertyId: "property:2",
      instructionId: null,
      section: "overview",
    });
    expect(
      parsePropertyRoute("#properties/agency-1/property:2/unknown"),
    ).toBeNull();
    expect(parsePropertyRoute("#properties/agency%3A1/property%3A2/instructions/instruction%3A3/work")).toEqual({
      organisationId: "agency:1",
      propertyId: "property:2",
      instructionId: "instruction:3",
      section: "work",
    });
    for (const unsafe of [
      "#properties/agency-1/property%2F2/overview",
      "#properties/agency-1/property%5C2/overview",
      "#properties/agency-1/%2E%2E/overview",
      "#properties/agency-1/property%252F2/overview",
      "#properties/agency-1/property%ZZ/overview",
    ]) expect(parsePropertyRoute(unsafe)).toBeNull();
  });

  it("gives each organisation, property and instruction a separate state identity", () => {
    const propertyA = parsePropertyRoute(
      "#properties/agency-1/property-a/overview",
    );
    const propertyB = parsePropertyRoute(
      "#properties/agency-1/property-b/overview",
    );
    const instruction = parsePropertyRoute(
      "#properties/agency-1/property-a/instructions/instruction-1/overview",
    );
    expect(propertyA).not.toBeNull();
    expect(propertyB).not.toBeNull();
    expect(instruction).not.toBeNull();
    expect(propertyResourceKey(propertyA!)).not.toBe(
      propertyResourceKey(propertyB!),
    );
    expect(propertyResourceKey(propertyA!)).not.toBe(
      propertyResourceKey(instruction!),
    );
  });

  it("only permits credential-free HTTPS source links", () => {
    expect(safeHttpsUrl("https://example.test/listing?id=1")).toBe(
      "https://example.test/listing?id=1",
    );
    expect(safeHttpsUrl("http://example.test/listing")).toBeNull();
    expect(safeHttpsUrl("https://user:secret@example.test/listing")).toBeNull();
    expect(safeHttpsUrl("not a url")).toBeNull();
  });

  it("presents source-removed properties as off market", () => {
    const removed = {
      status: "removed_from_source_catalogue",
      marketingType: "sale",
      priceDisplay: "€500,000",
    };
    expect(isRemovedFromSourceCatalogue(removed)).toBe(true);
    expect(propertyStatusLabel(removed)).toBe("Removed from source catalogue");
    expect(propertyPriceLabel(removed)).toBe("Off market");
    expect(propertyStatusLabel({ ...removed, status: "for_sale" })).toBe("For sale");
    expect(propertyPriceLabel({ ...removed, status: "for_sale" })).toBe("€500,000");
  });

  it("binds edits to both current revisions when an instruction is selected", () => {
    const property = {
      id: "property-1",
      revision: 7,
      editor: { instruction: { id: "instruction-1", revision: 4 } },
    } as unknown as CatalogueProperty;
    expect(propertyEditVersion(property)).toEqual({
      id: "property-1",
      expectedRevision: 7,
      expectedInstruction: { id: "instruction-1", revision: 4 },
    });
  });

  it("scopes instruction drafts by instruction identity at equal revisions", () => {
    const first = {
      id: "property-1",
      revision: 7,
      editor: { instruction: { id: "instruction-1", revision: 4 } },
    } as unknown as CatalogueProperty;
    const second = {
      ...first,
      editor: { instruction: { id: "instruction-2", revision: 4 } },
    } as unknown as CatalogueProperty;
    expect(propertyEditorDraftScope(first)).toEqual({
      instructionId: "instruction-1",
      baseRevision: "p:7:i:13:instruction-1:r:4",
    });
    expect(propertyEditorDraftScope(first).baseRevision).not.toBe(
      propertyEditorDraftScope(second).baseRevision,
    );
    expect(
      propertyEditorDraftScope({
        ...first,
        editor: { instruction: null },
      } as unknown as CatalogueProperty),
    ).toEqual({ baseRevision: "p:7", legacyBaseRevision: "7:0" });
    const longest = propertyEditorDraftScope({
      ...first,
      revision: Number.MAX_SAFE_INTEGER,
      editor: {
        instruction: {
          id: "x".repeat(128),
          revision: Number.MAX_SAFE_INTEGER,
        },
      },
    } as unknown as CatalogueProperty);
    expect(longest.baseRevision.length).toBeLessThanOrEqual(200);
  });

  it("takes the latest instruction price and deduplicates record identifiers", () => {
    const instruction = {
      id: "instruction-1",
      revision: 2,
      serviceType: "sale",
      status: "draft",
      priceDisplay: null,
      amountCents: 250_000,
      qualifier: "Guide",
      rentFrequency: null,
      saleMethod: null,
      branchLabel: null,
      startDate: null,
      websiteEnabled: false,
      data: {},
    };
    expect(latestInstructionPrice(instruction)).toEqual({
      amountCents: 250_000,
      qualifier: "Guide",
    });
    expect(splitIds("party-1, party-2, party-1, ,party-3")).toEqual([
      "party-1",
      "party-2",
      "party-3",
    ]);
  });

  it("offers only CRM-authorised work status transitions", () => {
    expect(allowedWorkStatusTransitions("task", "open")).toEqual([
      "in_progress",
      "completed",
      "cancelled",
    ]);
    expect(allowedWorkStatusTransitions("task", "completed")).toEqual([]);
    expect(allowedWorkStatusTransitions("enquiry", "new")).toEqual([
      "assigned",
      "closed",
      "spam",
    ]);
    expect(allowedWorkStatusTransitions("enquiry", "assigned")).not.toContain(
      "qualified",
    );
    expect(allowedWorkStatusTransitions("viewing", "proposed")).toEqual([
      "cancelled",
    ]);
    expect(allowedWorkStatusTransitions("viewing", "scheduled")).toEqual([
      "completed",
      "no_show",
    ]);
    expect(allowedWorkStatusTransitions("viewing", "scheduled")).not.toContain(
      "cancelled",
    );
    expect(allowedWorkStatusTransitions("viewing", "completed")).toEqual([]);
  });

  it("builds a complete instruction draft without inventing commercial terms", () => {
    const createdAt = "2026-11-11T12:00:00.000Z";
    const draft = draftInstructionData({
      propertyId: "property-1",
      serviceType: "letting",
      saleMethod: "",
      clientPartyIds: ["party-1"],
      assignedAgentId: "user-1",
      branchLabel: "",
      agencyArrangement: "joint",
      createdAt,
    });
    expect(draft).toMatchObject({
      propertyId: "property-1",
      serviceType: "letting",
      saleMethod: "not_applicable",
      clientPartyIds: ["party-1"],
      assignedAgentId: "user-1",
      branchLabel: null,
      agencyArrangement: "joint",
      status: "draft",
      statusHistory: [
        { status: "draft", at: createdAt, by: "user-1", reason: null },
      ],
      advisedValueCents: null,
      rentFrequency: null,
      agreedFeeCents: null,
      feeBasis: null,
      vatTreatment: null,
      marketingApprovedAt: null,
      publicationReferences: [],
    });
  });

  it("uses scope-accurate property work empty states", () => {
    expect(propertyWorkEmptyMessage("tasks", false)).toBe(
      "No tasks are linked to this property.",
    );
    expect(propertyWorkEmptyMessage("enquiries", false)).toBe(
      "No enquiries are recorded for this property.",
    );
    expect(propertyWorkEmptyMessage("transactions", false)).toBe(
      "No transaction has started for this property.",
    );
    expect(propertyWorkEmptyMessage("documents", true)).toBe(
      "No documents have been shared with this instruction.",
    );
    expect(propertyWorkEmptyMessage("activities", true)).toBe(
      "No shared activity has been recorded for this instruction.",
    );
  });

  it("recognises only the exact brochure review blockers", () => {
    expect(
      needsPropertyMarketingReview({
        instructions: [
          {
            blockers: [
              "Review the current property marketing facts before brochure generation.",
            ],
          },
        ],
      }),
    ).toBe(true);
    expect(
      needsPropertyMarketingReview({
        instructions: [
          {
            blockers: [
              "Marketing approval is required before brochure generation.",
            ],
          },
        ],
      }),
    ).toBe(false);
    expect(
      needsInstructionMarketingApproval({
        blockers: [
          "Re-approve the current instruction marketing facts before brochure generation.",
        ],
      }),
    ).toBe(true);
    expect(
      needsInstructionMarketingApproval({
        blockers: [
          "Review the current property marketing facts before brochure generation.",
        ],
      }),
    ).toBe(false);
  });

  it("permits review only for current full-scope canonical records", () => {
    expect(
      canReviewPropertyMarketing("full", {
        id: "property-1",
        archivedAt: null,
      }),
    ).toBe(true);
    expect(
      canReviewPropertyMarketing("catalogue_demo", {
        id: "property-1",
        archivedAt: null,
      }),
    ).toBe(false);
    expect(
      canReviewPropertyMarketing("full", {
        id: "property-1",
        archivedAt: "2026-11-11T12:00:00.000Z",
      }),
    ).toBe(false);

    const ber = {
      id: "ber-1",
      revision: 4,
      archivedAt: null,
      data: { propertyId: "property-1", rating: "B2" },
    };
    expect(
      isExactMarketingReviewRecord(ber, {
        id: "ber-1",
        revision: 4,
        propertyId: "property-1",
      }),
    ).toBe(true);
    expect(
      isExactMarketingReviewRecord(ber, {
        id: "ber-1",
        revision: 3,
        propertyId: "property-1",
      }),
    ).toBe(false);
    expect(
      isExactMarketingReviewRecord(ber, {
        id: "ber-1",
        revision: 4,
        propertyId: "property-2",
      }),
    ).toBe(false);
    expect(
      isExactMarketingReviewRecord(
        { ...ber, archivedAt: "2026-11-11T12:00:00.000Z" },
        { id: "ber-1", revision: 4, propertyId: "property-1" },
      ),
    ).toBe(false);
    expect(
      isExactMarketingReviewRecord(
        { ...ber, archivedAt: undefined },
        { id: "ber-1", revision: 4, propertyId: "property-1" },
      ),
    ).toBe(false);
  });

  it("loads source materials only for active estate properties", () => {
    expect(canLoadPropertySourceMaterials({ archivedAt: null }, true)).toBe(
      true,
    );
    expect(
      canLoadPropertySourceMaterials(
        { archivedAt: "2026-11-11T12:00:00.000Z" },
        true,
      ),
    ).toBe(false);
    expect(canLoadPropertySourceMaterials({ archivedAt: null }, false)).toBe(
      false,
    );
  });
});
