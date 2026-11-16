import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { OfficeClient } from "../apps/frontend/src/adapters/office-client.js";
import type { PropertyClient } from "../apps/frontend/src/adapters/property-client.js";
import { canCreateProperty } from "../apps/frontend/src/contracts/capabilities.js";
import type { AuthenticatedOfficeProfile } from "../apps/frontend/src/contracts/account.js";
import { CreatePropertyPage } from "../apps/frontend/src/features/marketing/CreatePropertyPage.js";
import { Directory } from "../apps/frontend/src/features/properties/Directory.js";
import { WebsitePage } from "../apps/frontend/src/features/website/WebsitePage.js";
import { PropertiesPage } from "../apps/frontend/src/features/properties/PropertiesPage.js";
import { ViewingPublicationActions, viewingPublicationInput } from "../apps/frontend/src/features/properties/WorkCollectionPanel.js";

const profile = (
  overrides: Partial<AuthenticatedOfficeProfile> = {},
): AuthenticatedOfficeProfile => ({
  authenticated: true,
  user: { id: "user-1", email: "user@example.test" },
  organisationId: "org-1",
  organisations: [{ id: "org-1", name: "Agency", role: "member" }],
  agencyExperience: true,
  estateAgents: { enabled: true },
  crmScope: "full",
  ...overrides,
});

const officeClient: OfficeClient = {
  request: vi.fn(),
  cancelPending: vi.fn(),
  dispose: vi.fn(),
};

const featureProps = (value: AuthenticatedOfficeProfile) => ({
  client: officeClient,
  profile: value,
  hash: "#properties/new",
  onNavigate: vi.fn(),
  onLaunch: vi.fn(async () => undefined),
  onProfileChange: vi.fn(async () => undefined),
  onLinkChat: vi.fn(async () => undefined),
});

describe("property creation capability", () => {
  it("matches the complete role, experience, Estate and CRM-scope matrix", () => {
    for (const role of ["owner", "admin", "member"] as const) {
      for (const agencyExperience of [true, false]) {
        for (const estateEnabled of [true, false]) {
          for (const crmScope of [
            "full",
            "catalogue_demo",
            null,
          ] as const) {
            expect(
              canCreateProperty(
                profile({
                  agencyExperience,
                  crmScope,
                  estateAgents: { enabled: estateEnabled },
                  organisations: [{ id: "org-1", name: "Agency", role }],
                }),
              ),
            ).toBe(
              estateEnabled &&
                (crmScope === null || agencyExperience),
            );
          }
        }
      }
    }
  });

  it("also allows an Estate-only profile that omits CRM scope", () => {
    const { crmScope, ...estateOnly } = profile({ agencyExperience: false });
    expect(crmScope).toBe("full");
    expect(canCreateProperty(estateOnly)).toBe(true);
  });

  it("requires a selected membership", () => {
    expect(canCreateProperty(profile({ organisationId: null }))).toBe(false);
    expect(
      canCreateProperty(
        profile({
          organisationId: "org-2",
          organisations: [{ id: "org-1", name: "Agency", role: "owner" }],
        }),
      ),
    ).toBe(false);
  });

  it("shows Add property in the CRM directory only when authorised", () => {
    const authorised = renderToStaticMarkup(
      createElement(Directory, {
        client: {} as PropertyClient,
        organisationId: "org-1",
        onNavigate: vi.fn(),
        canCreate: true,
      }),
    );
    const denied = renderToStaticMarkup(
      createElement(Directory, {
        client: {} as PropertyClient,
        organisationId: "org-1",
        onNavigate: vi.fn(),
        canCreate: false,
      }),
    );
    expect(authorised).toContain('href="#properties/new"');
    expect(authorised).toContain("Add property");
    expect(denied).not.toContain("Add property");
  });

  it("does not show source catalogue administration in Properties", () => {
    for (const role of ["owner", "admin", "member"] as const) {
      const markup = renderToStaticMarkup(createElement(PropertiesPage, {
        ...featureProps(profile({ organisations: [{ id: "org-1", name: "Agency", role }] })),
        hash: "#properties",
      }));
      expect(markup).not.toContain("Manage source catalogue");
      expect(markup).not.toContain("Catalogue manifest");
    }
  });

  it("places submissions on Website and preserves staff and administrator access", () => {
    const render = (role: "owner" | "admin" | "member", page: "website" | "properties") => renderToStaticMarkup(
      createElement(page === "website" ? WebsitePage : PropertiesPage, {
        ...featureProps(profile({ organisations: [{ id: "org-1", name: "Agency", role }] })),
        hash: page === "website" ? "#website/submissions" : "#properties",
      }),
    );
    for (const role of ["owner", "admin", "member"] as const) {
      expect(render(role, "properties")).not.toContain("Website submissions");
      expect(render(role, "properties")).not.toContain("Submission form settings");
      expect(render(role, "website")).toContain("Website submissions");
    }
    expect(render("owner", "website")).toContain("Submission form settings");
    expect(render("admin", "website")).toContain("Submission form settings");
    expect(render("member", "website")).not.toContain("Submission form settings");
    expect(render("member", "website")).not.toContain(">News</a>");
  });

  it("requires explicit confirmation for eligible open-viewing publication and always permits removal", () => {
    const record = { id: "viewing-1", revision: 4, kind: "viewing", updatedAt: "2026-11-15T14:00:00Z", data: {} };
    expect(viewingPublicationInput(record, true)).toEqual({ id: "viewing-1", expectedRevision: 4,
      published: true, confirmedOpenToPublic: true });
    expect(viewingPublicationInput(record, false)).toEqual({ id: "viewing-1", expectedRevision: 4,
      published: false });
    const render = (data: Record<string, unknown>) => renderToStaticMarkup(createElement(ViewingPublicationActions, {
      client: {} as PropertyClient,
      record: { ...record, data },
      onSaved: vi.fn(),
    }));
    const publish = render({ groupOrOpenViewing: true, status: "scheduled",
      publicOpenViewing: { published: false, publishedAt: null, publishedBy: null } });
    expect(publish).toContain("Publish open viewing");
    expect(publish).toContain('type="checkbox" required=""');
    expect(publish).toContain('name="confirmedOpenToPublic"');
    expect(publish).toContain("Anyone may attend this viewing without a private invitation.");
    const remove = render({ groupOrOpenViewing: true, status: "completed",
      publicOpenViewing: { published: true, publishedAt: "2026-11-15T13:00:00Z", publishedBy: "user-1" } });
    expect(remove).toContain("Remove from website");
    expect(remove).not.toContain('name="confirmedOpenToPublic"');
    expect(render({ groupOrOpenViewing: false, status: "scheduled" })).toBe("");
  });

  it("fails closed before mounting either create surface on a deep link", () => {
    const renderCreate = vi.fn(() => createElement("p", null, "Create form"));
    const denied = profile({ agencyExperience: false });
    const propertiesMarkup = renderToStaticMarkup(
      createElement(PropertiesPage, {
        ...featureProps(denied),
        renderCreateProperty: renderCreate,
      }),
    );
    const createMarkup = renderToStaticMarkup(
      createElement(CreatePropertyPage, featureProps(denied)),
    );
    expect(renderCreate).not.toHaveBeenCalled();
    expect(propertiesMarkup).toContain("Property creation unavailable");
    expect(createMarkup).toContain("Property creation unavailable");
    expect(createMarkup).not.toContain("Create property");
  });

  it("mounts the delegated create surface for an authorised deep link", () => {
    const renderCreate = vi.fn(() => createElement("p", null, "Create form"));
    const markup = renderToStaticMarkup(
      createElement(PropertiesPage, {
        ...featureProps(profile()),
        renderCreateProperty: renderCreate,
      }),
    );
    expect(renderCreate).toHaveBeenCalledOnce();
    expect(markup).toContain("Create form");
  });
});
