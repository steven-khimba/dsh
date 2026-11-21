import type { Route } from "@playwright/test";

export const profile = {
  authenticated: true,
  user: { id: "proof-user", email: "proof@example.test" },
  organisationId: "proof-org",
  organisations: [{ id: "proof-org", name: "Proof agency", role: "owner" }],
  agencyExperience: true,
  crmScope: "full",
  crmPeopleEnabled: true,
};

export function property(id: string, title: string, revision = 1) {
  return {
    id,
    revision,
    title,
    address: `${title}, Dublin`,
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
    sourceMedia: [],
    archivedPhotos: [],
    editor: {
      internalReference: id.toUpperCase(),
      address: {
        lines: [`${title}, Dublin`],
        localityOrTownland: null,
        townOrCity: "Dublin",
        countyOrRegion: "Dublin",
        postalCode: null,
        countryCode: "IE",
      },
      description: `${title} description`,
      saleMethod: "private_treaty",
      priceOverridden: false,
      saleMethodOverridden: false,
      sourceVirtualTours: [],
      agencyVirtualTours: [],
      sourceMapLocation: null,
      publicMapLocation: null,
      instruction: null,
    },
  };
}

export function instruction(
  id: string,
  serviceType: "sale" | "letting" = "sale",
) {
  return {
    id,
    revision: 4,
    serviceType,
    status: "draft",
    priceDisplay: "€500,000",
    saleMethod: serviceType === "sale" ? "private_treaty" : "not_applicable",
    branchLabel: null,
    startDate: null,
    endDate: null,
    assignedAgentId: "proof-user",
    rentFrequency: serviceType === "letting" ? "month" : null,
    updatedAt: "2026-11-12T12:00:00.000Z",
  };
}

export function instructionEditorProjection(
  value: ReturnType<typeof instruction>,
) {
  return {
    id: value.id,
    revision: value.revision,
    amountCents: 50_000_000,
    qualifier: "Guide",
    rentFrequency: value.rentFrequency,
    websiteEnabled: false,
  };
}

export function instructionRecord(
  value: ReturnType<typeof instruction>,
  propertyId: string,
) {
  return {
    id: value.id,
    kind: "instruction",
    revision: value.revision,
    archivedAt: null,
    data: {
      propertyId,
      serviceType: value.serviceType,
      status: value.status,
      saleMethod: value.saleMethod,
      branchLabel: value.branchLabel,
      startDate: value.startDate,
      rentFrequency: value.rentFrequency,
      priceHistory: [{ amountCents: 50_000_000, qualifier: "Guide" }],
      clientPartyIds: ["client-1"],
      authorisedRepresentativePartyIds: ["representative-1"],
      assignedAgentId: value.assignedAgentId,
    },
  };
}

export function propertyDraftData(
  value: ReturnType<typeof property>,
  title: string,
) {
  return {
    values: {
      title,
      internalReference: value.editor.internalReference,
      subtype: value.subtype,
      bedrooms: String(value.bedrooms),
      bathrooms: String(value.bathrooms),
      addressLines: value.editor.address.lines.join("\n"),
      localityOrTownland: "",
      townOrCity: value.editor.address.townOrCity,
      countyOrRegion: value.editor.address.countyOrRegion,
      postalCode: "",
      countryCode: value.editor.address.countryCode,
      buildingArea: String(value.buildingAreaSquareMetres),
      landArea: "",
      saleMethod: value.editor.saleMethod,
      priceDisplay: value.priceDisplay,
      status: value.status,
      marketingType: value.marketingType,
      amount: "",
      qualifier: "",
      description: `${title} recovered description`,
    },
  };
}

export async function fulfilOperation(
  route: Route,
  result: unknown,
): Promise<void> {
  await route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { result },
  });
}
