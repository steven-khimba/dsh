import { describe, expect, it } from "vitest";
import { conversationHandoff, destinationOrganisation, resolveAccountLocation } from "../apps/frontend/src/navigation.js";

const access = { agencyExperience: true, peopleEnabled: true, crmScope: "full" as const, settingsElevated: true };
describe("frontend account navigation", () => {
  it('keeps exact conversation handoffs scoped to their encoded organisation', () => {
    const organisation = Buffer.from('org:one').toString('base64url');
    const session = Buffer.from('work/session-one').toString('base64url');
    const hash = `#work/conversation/${organisation}/${session}`;
    expect(conversationHandoff(hash)).toEqual({ organisationId: 'org:one', sessionId: 'work/session-one' });
    expect(destinationOrganisation(hash)).toBe('org:one');
    expect(resolveAccountLocation(hash, access)).toEqual({ section: 'work', hash, redirected: false });
    expect(conversationHandoff('#work/conversation/not%2Fsafe/session')).toBeUndefined();
    expect(conversationHandoff('#work/conversation/b3JnLWE')).toBeUndefined();
  });
  it("keeps Full CRM register links inside Properties and scopes their record routes", () => {
    const detail = "#properties/valuations/org-a/case-a";
    const prefill = "#properties/prospects/new/aab9af0d-a615-4cf8-a19c-a6014ce6cc41";
    expect(resolveAccountLocation(detail, access)).toEqual({ section: "properties", hash: detail, redirected: false });
    expect(resolveAccountLocation(prefill, access)).toEqual({ section: "properties", hash: prefill, redirected: false });
    expect(destinationOrganisation(detail)).toBe("org-a");
    expect(destinationOrganisation(prefill)).toBeUndefined();
    expect(resolveAccountLocation(detail, { ...access, crmScope: "catalogue_demo" }).hash).toBe("#properties");
    expect(resolveAccountLocation("#properties/prospects/new/invalid-token", access).hash).toBe("#today");
  });
  it("opens To-Do as a private workspace destination", () => {
    expect(resolveAccountLocation('#todo', access)).toEqual({ section: 'todo', hash: '#todo', redirected: false });
  });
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

  it("opens legacy marketing links on the property overview", () => {
    expect(resolveAccountLocation("#properties/org-a/property-a/marketing/sources", access)).toEqual({
      section: "properties",
      hash: "#properties/org-a/property-a/overview",
      redirected: true,
    });
    expect(resolveAccountLocation("#properties/org-a/property-a/marketing/sources", { ...access, crmScope: null, estateEnabled: true })).toEqual({
      section: "properties", hash: "#properties/org-a/property-a/marketing/sources", redirected: false,
    });
  });
  it("canonicalises encoded entity links and decodes organisation checks", () => {
    expect(resolveAccountLocation("#properties/org:one/property:one/instructions/instruction:one/work", access)).toEqual({
      section: "properties",
      hash: "#properties/org%3Aone/property%3Aone/instructions/instruction%3Aone/work",
      redirected: true,
    });
    expect(resolveAccountLocation("#properties/org%3Aone/property%3Aone/instructions/instruction%3Aone/work", access)).toEqual({
      section: "properties",
      hash: "#properties/org%3Aone/property%3Aone/instructions/instruction%3Aone/work",
      redirected: false,
    });
    expect(resolveAccountLocation("#people/org:one/person:one", access)).toEqual({
      section: "people", hash: "#people/org%3Aone/person%3Aone", redirected: true,
    });
    expect(destinationOrganisation("/properties/org%3Aone/property%3Aone/overview")).toBe("org:one");
    expect(destinationOrganisation("/people/org:one/person:one")).toBe("org:one");
    expect(destinationOrganisation("/people/staff")).toBeUndefined();
    expect(destinationOrganisation("/people/organisations")).toBeUndefined();
    expect(destinationOrganisation("/people/groups")).toBeUndefined();
    expect(resolveAccountLocation("#people/staff", access)).toEqual({ section: "people", hash: "#people/staff", redirected: false });
    expect(resolveAccountLocation("#people/organisations", access)).toEqual({ section: "people", hash: "#people/organisations", redirected: false });
    expect(resolveAccountLocation("#people/groups", access)).toEqual({ section: "people", hash: "#people/groups", redirected: false });
  });
  it("maps old links onto canonical subordinate destinations", () => {
    const redirects = new Map([
      ["#properties/org-a/property-a/instructions/instruction-a/marketing", "#properties/org-a/property-a/instructions/instruction-a/overview"],
      ["#chats", "#today"],
      ["#connections", "#settings/connections"],
      ["#files", "#work/files"],
      ["#catalogue/org-a/property-a", "#properties/org-a/property-a"],
      ["#legacy-properties", "#properties"],
      ["#properties/org-a/property-a/details", "#properties/org-a/property-a/overview"],
      ["#properties/org-a/property-a/assets", "#properties/org-a/property-a/documents"],
      ["#properties/org-a/property-a/campaign", "#properties/org-a/property-a/overview"],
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

  it("keeps focused settings destinations", () => {
    for (const section of ["account", "agency", "connections", "team", "history", "advanced"]) {
      expect(resolveAccountLocation(`#settings/${section}`, access)).toEqual({
        section: "settings", hash: `#settings/${section}`, redirected: false,
      });
    }
    expect(resolveAccountLocation("#settings/unknown", access).hash).toBe("#today");
  });

  it("canonicalises settings destinations the current member cannot use", () => {
    expect(resolveAccountLocation("#settings/team", { ...access, settingsElevated: false })).toEqual({
      section: "settings", hash: "#settings/account", redirected: true,
    });
    expect(resolveAccountLocation("#settings/usage", access)).toEqual({
      section: "settings", hash: "#settings/usage", redirected: false,
    });
    expect(resolveAccountLocation("#settings/usage", { ...access, settingsElevated: false })).toEqual({
      section: "settings", hash: "#settings/account", redirected: true,
    });
    expect(resolveAccountLocation("#settings/agency", {
      agencyExperience: false, peopleEnabled: false, crmScope: null, settingsElevated: false, estateEnabled: true,
    })).toEqual({ section: "settings", hash: "#settings/account", redirected: true });
  });

  it('keeps Agency settings available for elevated valuation reviewers', () => {
    expect(resolveAccountLocation('#settings/agency', {
      agencyExperience: false, peopleEnabled: false, crmScope: null, settingsElevated: true, estateEnabled: true,
    })).toEqual({ section: 'settings', hash: '#settings/agency', redirected: false });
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
    for (const hash of [
      "#properties/org-a/property%2Fa/overview",
      "#properties/org-a/property%5Ca/overview",
      "#properties/org-a/%2E%2E/overview",
      "#properties/org-a/property%252Fa/overview",
      "#people/org-a/person%2Fa",
    ]) expect(resolveAccountLocation(hash, access).hash).toBe("#today");
    expect(destinationOrganisation("/properties/org-a/property%2Fa/overview")).toBeUndefined();
    expect(destinationOrganisation("/properties/org-a/property-a/unknown")).toBeUndefined();
    expect(destinationOrganisation("/people/org-a/person-a/extra")).toBeUndefined();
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

describe('Website destinations', () => {
  it('opens canonical destinations only for elevated CRM users', () => {
    expect(resolveAccountLocation('#website', access)).toEqual({ section: 'website', hash: '#website/pages', redirected: true });
    for (const tab of ['pages', 'news', 'settings']) {
      expect(resolveAccountLocation(`#website/${tab}`, access)).toEqual({ section: 'website', hash: `#website/${tab}`, redirected: false });
    }
    expect(resolveAccountLocation('#website/news', { ...access, settingsElevated: false })).toEqual({ section: 'website', hash: '#website/submissions', redirected: true });
    expect(resolveAccountLocation('#website/submissions', { ...access, settingsElevated: false })).toEqual({ section: 'website', hash: '#website/submissions', redirected: false });
    expect(resolveAccountLocation('#website/news', { ...access, crmScope: null }).section).toBe('today');
  });
});
