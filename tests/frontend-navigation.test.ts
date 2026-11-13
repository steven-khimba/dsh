import { describe, expect, it } from "vitest";
import { resolveAccountLocation } from "../apps/frontend/src/navigation.js";

const access = { agencyExperience: true, peopleEnabled: true, crmScope: "full" as const };
describe("frontend account navigation", () => {
  it("opens the authorised private calendar for agency and general workspaces", () => {
    for (const value of [access, { agencyExperience: false, peopleEnabled: false }]) {
      expect(resolveAccountLocation("#calendar", value)).toEqual({ section: "calendar", hash: "#calendar", redirected: false });
      expect(resolveAccountLocation("#calendar/week/2026-11-13", value)).toEqual({ section: "calendar", hash: "#calendar/week/2026-11-13", redirected: false });
    }
  });

  it("rejects malformed calendar view and date routes", () => {
    for (const hash of ["#calendar/year/2026-11-13", "#calendar/day/2026-02-30", "#calendar/week/today"]) {
      expect(resolveAccountLocation(hash, access)).toEqual({ section: "today", hash: "#today", redirected: true });
    }
  });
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

  it("aligns saved links with the workspace capability gates", () => {
    expect(resolveAccountLocation("#work", access)).toEqual({ section: "today", hash: "#today", redirected: true });
    expect(resolveAccountLocation("#work/files", access)).toEqual({ section: "work", hash: "#work/files", redirected: false });
    expect(resolveAccountLocation("#properties/org-a/property-a", {
      agencyExperience: false, peopleEnabled: false, crmScope: null, estateEnabled: false,
    })).toEqual({ section: "work", hash: "#work", redirected: true });
    expect(resolveAccountLocation("#properties", {
      agencyExperience: true, peopleEnabled: false, crmScope: null, estateEnabled: false,
    })).toEqual({ section: "properties", hash: "#properties", redirected: false });
    expect(resolveAccountLocation("#properties", {
      agencyExperience: false, peopleEnabled: false, crmScope: null, estateEnabled: false,
    })).toEqual({ section: "properties", hash: "#properties", redirected: false });
    expect(resolveAccountLocation("#properties/org-a/property-a", {
      agencyExperience: true, peopleEnabled: false, crmScope: null, estateEnabled: false,
    })).toEqual({ section: "today", hash: "#today", redirected: true });
    expect(resolveAccountLocation("#properties/org-a/property-a", {
      agencyExperience: false, peopleEnabled: false, crmScope: null, estateEnabled: true,
    })).toEqual({ section: "properties", hash: "#properties/org-a/property-a", redirected: false });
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
