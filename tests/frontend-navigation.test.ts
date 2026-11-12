import { describe, expect, it } from "vitest";
import { resolveAccountLocation } from "../apps/frontend/src/navigation.js";

const access = { agencyExperience: true, peopleEnabled: true };
describe("frontend account navigation", () => {
  it("keeps canonical record links", () => {
    expect(
      resolveAccountLocation(
        "#properties/org-a/property-a/instructions/instruction-a/documents",
        access,
      ).redirected,
    ).toBe(false);
    expect(
      resolveAccountLocation("#people/org-a/person-a", access).section,
    ).toBe("people");
  });
  it("maps compatibility destinations without duplicate navigation", () => {
    expect(resolveAccountLocation("#chats", access)).toEqual({
      section: "today",
      hash: "#today",
      redirected: true,
    });
    expect(resolveAccountLocation("#connections", access)).toEqual({
      section: "settings",
      hash: "#settings",
      redirected: true,
    });
    expect(
      resolveAccountLocation("#catalogue/org-a/property-a", access).hash,
    ).toBe("#properties/org-a/property-a");
    expect(resolveAccountLocation("#legacy-properties", access).hash).toBe(
      "#properties",
    );
    expect(
      resolveAccountLocation("#properties/org-a/property-a/details", {
        ...access,
        crmScope: "full",
      }).hash,
    ).toBe("#properties/org-a/property-a/overview");
    expect(
      resolveAccountLocation("#properties/org-a/property-a/assets", {
        ...access,
        crmScope: "full",
      }).hash,
    ).toBe("#properties/org-a/property-a/documents");
    expect(
      resolveAccountLocation("#properties/org-a/property-a/campaign", {
        ...access,
        crmScope: "full",
      }).hash,
    ).toBe("#properties/org-a/property-a/marketing");
    expect(
      resolveAccountLocation("#properties/org-a/property-a/history", {
        ...access,
        crmScope: "full",
      }).hash,
    ).toBe("#properties/org-a/property-a/activity");
  });

  it("rejects traversal and unknown property destinations", () => {
    expect(
      resolveAccountLocation("#properties/org-a/../settings", {
        ...access,
        crmScope: "full",
      }).hash,
    ).toBe("#today");
    expect(
      resolveAccountLocation("#properties/org-a/property-a/unknown", {
        ...access,
        crmScope: "full",
      }).hash,
    ).toBe("#today");
  });
  it("does not expose People without capability", () => {
    expect(
      resolveAccountLocation("#people/org-a/person-a", {
        ...access,
        peopleEnabled: false,
      }).section,
    ).toBe("today");
  });
});
