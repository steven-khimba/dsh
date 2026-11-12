import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { OfficeClient } from "../apps/frontend/src/adapters/office-client.js";
import type { PropertyClient } from "../apps/frontend/src/adapters/property-client.js";
import { canCreateProperty } from "../apps/frontend/src/contracts/capabilities.js";
import type { AuthenticatedOfficeProfile } from "../apps/frontend/src/contracts/account.js";
import { CreatePropertyPage } from "../apps/frontend/src/features/marketing/CreatePropertyPage.js";
import { Directory } from "../apps/frontend/src/features/properties/Directory.js";
import { PropertiesPage } from "../apps/frontend/src/features/properties/PropertiesPage.js";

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
        canImportDemo: false,
        canCreate: true,
      }),
    );
    const denied = renderToStaticMarkup(
      createElement(Directory, {
        client: {} as PropertyClient,
        organisationId: "org-1",
        onNavigate: vi.fn(),
        canImportDemo: false,
        canCreate: false,
      }),
    );
    expect(authorised).toContain('href="#properties/new"');
    expect(authorised).toContain("Add property");
    expect(denied).not.toContain("Add property");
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
