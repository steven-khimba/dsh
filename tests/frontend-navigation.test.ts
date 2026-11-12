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
  it("maps old links onto canonical subordinate destinations", () => {
    const redirects = new Map([
      ["#chats", "#today"],
      ["#connections", "#settings"],
      ["#files", "#work/files"],
      ["#catalogue/org-a/property-a", "#properties/org-a/property-a"],
      ["#legacy-properties", "#properties"],
      ["#properties/org-a/property-a/details", "#properties/org-a/property-a/overview"],
      ["#properties/org-a/property-a/assets", "#properties/org-a/property-a/documents"],
      ["#properties/org-a/property-a/campaign", "#properties/org-a/property-a/marketing"],
      ["#properties/org-a/property-a/history", "#properties/org-a/property-a/activity"],
    ]);
    for (const [hash, canonical] of redirects) {
      expect(resolveAccountLocation(hash, { ...access, crmScope: "full" })).toMatchObject({
        hash: canonical,
        redirected: true,
      });
    }
    expect(resolveAccountLocation("#work/files", access)).toEqual({ section: "work", hash: "#work/files", redirected: false });
  });

  it("keeps Work as the clean non-agency home", () => {
    const general = { agencyExperience: false, peopleEnabled: false, crmScope: null } as const;
    expect(resolveAccountLocation("#work", general)).toEqual({ section: "work", hash: "#work", redirected: false });
    expect(resolveAccountLocation("#today", general)).toEqual({ section: "work", hash: "#work", redirected: true });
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
