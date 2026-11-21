import {
  expect,
  test as browserTest,
  type Page,
  type Route,
  type TestInfo,
} from "@playwright/test";
import { test } from "./embedded-office.js";

const profile = {
  authenticated: true,
  user: { id: "proof-user", email: "proof@example.test" },
  organisationId: "proof-org",
  organisations: [{ id: "proof-org", name: "Proof agency", role: "owner" }],
  agencyExperience: true,
  crmScope: "full",
  crmPeopleEnabled: true,
};

function property(id: string, title: string, revision = 1) {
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

function instruction(id: string, serviceType: "sale" | "letting" = "sale") {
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

function instructionEditorProjection(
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

function instructionRecord(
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

function propertyDraftData(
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

test("source-removed properties are labelled off market in the directory and detail", async ({ page }) => {
  const removed = {
    ...property("property-source-removed", "Source removed home"),
    status: "Removed from source catalogue",
  };
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (operation === "property.catalogue.list") {
      await fulfilOperation(route, { properties: [removed], next: null });
      return;
    }
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: removed,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto("/account-proof#properties");
  const card = page.getByRole("link", { name: /Source removed home/ });
  await expect(card.getByText("Removed from source catalogue", { exact: true })).toBeVisible();
  await expect(card.getByText("Off market", { exact: true })).toBeVisible();
  await expect(card.getByText("€500,000", { exact: true })).toHaveCount(0);

  await card.click();
  const pricing = page.locator(".property-hero__pricing");
  await expect(pricing.getByText("Removed from source catalogue", { exact: true })).toBeVisible();
  await expect(pricing.getByText("Off market", { exact: true })).toBeVisible();
  await expect(pricing.getByText("€500,000", { exact: true })).toHaveCount(0);
  await expect(pricing.getByText("Removed from source catalogue", { exact: true })).toBeVisible();
  await expect(page.locator(".property-facts").getByText("Removed from source catalogue", { exact: true })).toHaveCount(0);
});

browserTest("a live CRM scope downgrade discards full property state and prefetched work", async ({ page }) => {
  const firstInstruction = instruction("instruction-scope-first", "sale");
  const secondInstruction = instruction("instruction-scope-second", "sale");
  const scopedProperty = (
    id: string,
    title: string,
    selected: ReturnType<typeof instruction>,
  ) => {
    const base = property(id, title, 9);
    return {
      ...base,
      editor: {
        ...base.editor,
        instruction: instructionEditorProjection(selected),
      },
    };
  };
  const first = scopedProperty(
    "property-scope-first",
    "Full scope property",
    firstInstruction,
  );
  const second = scopedProperty(
    "property-scope-second",
    "Prefetched full property",
    secondInstruction,
  );
  let currentProfile = profile;
  let profileReads = 0;
  const workReads = new Map<string, number>();
  const catalogueReads: string[] = [];
  let markCatalogueStarted: (() => void) | undefined;
  const catalogueStarted = new Promise<void>((resolve) => {
    markCatalogueStarted = resolve;
  });
  let releaseCatalogue: (() => void) | undefined;
  const catalogueRelease = new Promise<void>((resolve) => {
    releaseCatalogue = resolve;
  });
  await page.route("**/api/me", (route) => {
    profileReads += 1;
    return route.fulfill({ json: currentProfile });
  });
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.catalogue.list") {
      await fulfilOperation(route, { properties: [first, second], next: null });
      return;
    }
    if (operation === "property.work.get") {
      const propertyId = String(body.input?.["propertyId"] ?? "");
      workReads.set(propertyId, (workReads.get(propertyId) ?? 0) + 1);
      const selected = propertyId === first.id ? firstInstruction : secondInstruction;
      await fulfilOperation(route, {
        property: propertyId === first.id ? first : second,
        instructions: [selected],
        selectedInstruction: selected,
        counts: {},
      });
      return;
    }
    if (operation === "instruction.get") {
      const id = String(body.input?.["id"] ?? "");
      const selected = id === firstInstruction.id
        ? firstInstruction
        : secondInstruction;
      await fulfilOperation(
        route,
        instructionRecord(
          selected,
          selected.id === firstInstruction.id ? first.id : second.id,
        ),
      );
      return;
    }
    if (operation === "property.catalogue.get") {
      catalogueReads.push(String(body.input?.["id"] ?? ""));
      markCatalogueStarted?.();
      await catalogueRelease;
      await route.fulfill({
        status: 503,
        headers: { "x-office-organisation": "proof-org" },
        json: { error: "Catalogue read unavailable." },
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto("/");
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.id = "office-panel-proof";
    frame.src = "/office-panel#properties";
    frame.addEventListener("load", () => {
      frame.contentWindow?.postMessage(
        { type: "dsh-office:panel-activity", active: true },
        location.origin,
      );
    });
    addEventListener("message", (event) => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin)
        return;
      const message = event.data as { readonly type?: unknown } | null;
      if (message?.type === "dsh-office:panel-ready")
        frame.contentWindow?.postMessage(
          { type: "dsh-office:panel-activity", active: true },
          location.origin,
        );
    });
    document.body.replaceChildren(frame);
  });
  const office = page.frameLocator("#office-panel-proof");
  const secondLink = office.getByRole("link", { name: /Prefetched full property/ });
  await expect(secondLink).toBeVisible();
  await secondLink.hover();
  await expect.poll(() => workReads.get(second.id)).toBe(1);

  await office.getByRole("link", { name: /Full scope property/ }).click();
  await expect(
    office.getByRole("heading", { name: "Full scope property" }),
  ).toBeVisible();
  await office.getByLabel("Property section").selectOption("work");
  await expect(office.locator("summary").filter({ hasText: /^Create task$/u })).toBeVisible();

  const settledProfileReads = profileReads;
  currentProfile = {
    ...profile,
    crmScope: "catalogue_demo",
    crmPeopleEnabled: false,
  };
  await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>("#office-panel-proof");
    if (!frame) throw new Error("Account panel missing");
    frame.contentWindow?.postMessage(
      { type: "dsh-office:refresh-profile" },
      location.origin,
    );
  });
  await expect.poll(() => profileReads).toBeGreaterThan(settledProfileReads);
  await catalogueStarted;
  expect(catalogueReads).toContain(first.id);
  await expect(
    office.getByRole("heading", { name: "Full scope property" }),
  ).toHaveCount(0);
  await expect(office.getByText("Create task", { exact: true })).toHaveCount(0);

  releaseCatalogue?.();
  await expect(office.getByText("Catalogue read unavailable.")).toBeVisible();
  await office.locator("html").evaluate((_, propertyId) => {
    location.hash = `#properties/proof-org/${propertyId}/overview`;
  }, second.id);
  await expect.poll(() => catalogueReads.includes(second.id)).toBe(true);
  await expect(
    office.getByRole("heading", { name: "Prefetched full property" }),
  ).toHaveCount(0);
  await expect(office.getByRole("button", { name: "Edit property" })).toHaveCount(0);
  expect(workReads.get(second.id)).toBe(1);
});

test("creates, schedules, publishes and removes an open viewing through reviewed workflows", async ({ page }: { page: Page }) => {
  const selected = instruction("instruction-viewing");
  const selectedProperty = property("property-viewing", "Viewing property", 5);
  const detail = { ...selectedProperty, editor: { ...selectedProperty.editor,
    instruction: instructionEditorProjection(selected) } };
  let viewing: Record<string, unknown> | undefined;
  let createInput: Record<string, unknown> | undefined;
  let proposalInput: Record<string, unknown> | undefined;
  const confirmationKeys: string[] = [], publicationBodies: Array<Record<string, unknown>> = [];
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/viewings/viewing-1/publication", async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    publicationBodies.push(body);
    const input = body["input"] as Record<string, unknown>;
    if (viewing) viewing = { ...viewing, revision: Number(input["expectedRevision"]) + 1,
      data: { ...(viewing["data"] as Record<string, unknown>), publicOpenViewing: { published: input["published"] } } };
    await route.fulfill({
      headers: { "x-office-organisation": "proof-org" },
      json: { result: { record: viewing } },
    });
  });
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    const body = route.request().postDataJSON() as { input?: Record<string, unknown>; idempotencyKey?: string };
    if (operation === "property.work.get") return fulfilOperation(route, { property: detail, instructions: [selected],
      selectedInstruction: selected, counts: { viewings: viewing ? 1 : 0 } });
    if (operation === "instruction.get") return fulfilOperation(route, instructionRecord(selected, selectedProperty.id));
    if (operation === "property.work.list") return fulfilOperation(route, {
      items: body.input?.["collection"] === "viewings" && viewing ? [viewing] : [], next: null,
    });
    if (operation === "record.create") {
      createInput = body.input;
      viewing = { id: "viewing-1", revision: 1, kind: "viewing", updatedAt: "2026-11-15T15:00:00.000Z",
        data: { ...(body.input?.["data"] as Record<string, unknown>), publicOpenViewing: { published: false } } };
      return fulfilOperation(route, viewing);
    }
    if (operation === "integration.connection.status") return fulfilOperation(route, { connections: [{
      id: "google-connection", provider: "google", status: "connected", capabilities: ["calendar.write"], calendarIds: ["primary"],
    }] });
    if (operation === "calendar.propose") {
      proposalInput = body.input;
      return fulfilOperation(route, { proposalId: "calendar-proposal-1", expiresAt: "2026-11-15T15:10:00.000Z",
        preview: { action: "create", organiser: { provider: "google", connectionId: "google-connection", calendarId: "primary" },
          title: "Provider-confirmed open viewing", location: "Provider-confirmed location",
          start: "2026-11-20T11:00:00.000Z", end: "2026-11-20T11:30:00.000Z", timezone: "Europe/Dublin",
          attendees: [], notificationRecipients: [], externalNotifications: false,
          notificationBehaviour: "No external invitations will be sent." } });
    }
    if (operation === "calendar.confirm") {
      confirmationKeys.push(body.idempotencyKey ?? "");
      if (viewing) viewing = { ...viewing, revision: 2,
        data: { ...(viewing["data"] as Record<string, unknown>), status: "scheduled" } };
      return fulfilOperation(route, { providerEventId: "provider-event-1" });
    }
    return fulfilOperation(route, {});
  });

  await page.goto("/account-proof#properties/proof-org/property-viewing/instructions/instruction-viewing/work");
  const composer = page.locator("details.property-composer").filter({ has: page.getByText("Create open viewing", { exact: true }) });
  await composer.locator("summary").click();
  await expect(composer.getByText("Shared with agency", { exact: true })).toBeVisible();
  await composer.getByLabel("Starts (Dublin)").fill("2026-11-20T10:00");
  await expect(composer.getByLabel("Ends (Dublin)")).toHaveValue("2026-11-20T10:30");
  await composer.getByRole("button", { name: "Create proposed viewing" }).click();
  await expect.poll(() => createInput).toMatchObject({ kind: "viewing", data: { propertyId: "property-viewing",
    instructionId: "instruction-viewing", assignedAgentId: "proof-user", groupOrOpenViewing: true, attendees: [], status: "proposed" } });

  await expect.poll(() => proposalInput).toMatchObject({ action: "create", appointmentId: "viewing-1",
    organiser: { provider: "google", connectionId: "google-connection", calendarId: "primary" }, appointmentRevision: 1, attendees: [] });
  await composer.getByRole("button", { name: "Skip calendar booking for now" }).click();
  await expect(composer.getByText("Viewing saved. Calendar booking can be completed later from its viewing row.")).toBeVisible();
  await composer.getByLabel("Starts (Dublin)").fill("2026-11-20T10:00");
  await expect(composer.getByLabel("Ends (Dublin)")).toHaveValue("2026-11-20T10:30");
  await composer.getByRole("button", { name: "Create proposed viewing" }).click();
  const confirmation = composer.locator(".calendar-confirmation");
  await expect(confirmation.getByText("Provider-confirmed open viewing", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("0 · None", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("No external invitations will be sent.")).toBeVisible();
  await composer.getByRole("button", { name: "Confirm calendar booking" }).click();
  const viewingItem = page.locator("section.property-panel").filter({ has: page.getByRole("heading", { name: "Viewings" }) })
    .locator("li").filter({ hasText: "Viewing" });
  await expect(viewingItem.getByText(/Booked through the CRM calendar workflow/u)).toBeVisible();
  expect(confirmationKeys).toEqual(["viewing-calendar-confirm:calendar-proposal-1"]);

  await viewingItem.getByText("Website publication", { exact: true }).click();
  await viewingItem.getByRole("checkbox").check();
  await viewingItem.getByRole("button", { name: "Publish open viewing" }).click();
  await expect.poll(() => publicationBodies).toHaveLength(1);
  expect(publicationBodies[0]).toMatchObject({ input: { id: "viewing-1", expectedRevision: 2, published: true,
    confirmedOpenToPublic: true } });
  const publicationActions = viewingItem.locator("details.record-actions").filter({ hasText: "Website publication" });
  await expect(publicationActions.locator("button", { hasText: "Remove from website" })).toHaveCount(1);
  await publicationActions.locator("summary").click();
  await expect(viewingItem.getByRole("button", { name: "Remove from website" })).toBeVisible();
  await viewingItem.getByRole("checkbox").check();
  await viewingItem.getByRole("button", { name: "Remove from website" }).click();
  await expect.poll(() => publicationBodies).toHaveLength(2);
  expect(publicationBodies[1]).toMatchObject({ input: { id: "viewing-1", expectedRevision: 3, published: false } });
});

async function fulfilOperation(route: Route, result: unknown): Promise<void> {
  await route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { result },
  });
}

test("mobile directory shows a full placeholder page while the first request loads", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let pending: Route | undefined;
  let notifyRequest: (() => void) | undefined;
  const requested = new Promise<void>(resolve => { notifyRequest = resolve; });
  await page.route("**/api/me", route => route.fulfill({ json: { ...profile, estateAgents: { enabled: true } } }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    if (operation !== "property.catalogue.list") return fulfilOperation(route, {});
    pending = route;
    notifyRequest?.();
  });
  await page.goto("/account-proof#properties");
  await requested;
  const placeholders = page.locator(".property-card--placeholder");
  await expect(placeholders).toHaveCount(24);
  await expect(placeholders.first()).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Loading properties…" })).toHaveCount(1);
  const add = await page.getByRole("link", { name: "Add property" }).boundingBox();
  const archive = await page.getByRole("button", { name: "Show archived properties" }).boundingBox();
  expect(add).not.toBeNull();
  expect(archive).not.toBeNull();
  expect(add!.x).toBeLessThan(archive!.x);
  const toolbar = page.locator(".property-directory__toolbar");
  const controls = await toolbar.locator(".property-directory__search, .property-directory__actions .ghost-icon-button").all();
  const boxes = await Promise.all(controls.map(control => control.boundingBox()));
  expect(boxes).toHaveLength(5);
  for (const box of boxes) {
    expect(box).not.toBeNull();
    expect(box!.y + box!.height / 2).toBeCloseTo(add!.y + add!.height / 2, 0);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
  await pending?.fulfill({ headers: { "x-office-organisation": "proof-org" }, json: { result: { properties: [], next: null } } });
  await expect(placeholders).toHaveCount(0);
  await expect(page.getByText("No properties are available yet.")).toBeVisible();
});

test("property directory automatically appends pages and can retry a failed page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests: { after?: string; query?: string }[] = [];
  let failed = false;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    if (operation !== "property.catalogue.list") return fulfilOperation(route, {});
    const body = route.request().postDataJSON() as { input: { after?: string; query?: string } };
    requests.push(body.input);
    if (body.input.query) return fulfilOperation(route, { properties: [property("filtered", "Filtered property")], next: null });
    if (body.input.after === "second" && !failed) {
      failed = true;
      return route.fulfill({ status: 500, headers: { "x-office-organisation": "proof-org" }, json: { error: { message: "Temporary failure" } } });
    }
    if (body.input.after === "second") return fulfilOperation(route, { properties: [property("second", "Second property")], next: null });
    return fulfilOperation(route, { properties: Array.from({ length: 24 }, (_, i) => property(`first-${String(i)}`, `First property ${String(i)}`)), next: "second" });
  });
  await page.goto("/account-proof#properties");
  await expect(page.getByRole("link", { name: /First property 0/ })).toBeVisible();
  await page.locator(".property-directory__more").scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Retry loading properties" })).toBeVisible();
  await expect(page.getByRole("link", { name: /First property 0/ })).toBeAttached();
  await page.getByRole("button", { name: "Retry loading properties" }).click();
  await expect(page.getByRole("link", { name: /Second property/ })).toBeVisible();
  expect(requests.filter(request => request.after === "second")).toHaveLength(2);
  await expect(page.getByRole("link", { name: /First property 0/ })).toBeAttached();
  await page.getByLabel("Search properties").fill("Filtered");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByRole("link", { name: /Filtered property/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /First property 0/ })).toHaveCount(0);
  expect(requests.at(-1)).toMatchObject({ query: "Filtered" });
  expect(requests.at(-1)?.after).toBeUndefined();
});

test("property directory keeps its structure and only preserves results for the same scope", async ({ page }) => {
  let stage: "initial" | "refresh" = "initial";
  let releaseRefresh: (() => void) | undefined;
  let releaseSearch: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  const searchStarted = new Promise<void>((resolve) => { releaseSearch = resolve; });
  let pendingRefresh: Route | undefined;
  let pendingSearch: Route | undefined;
  let matchingSearches = 0;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    if (operation !== "property.catalogue.list") return fulfilOperation(route, {});
    const body = route.request().postDataJSON() as { input?: { query?: string } };
    if (body.input?.query === "Property B") {
      matchingSearches += 1;
      if (matchingSearches > 1) {
        await route.fulfill({
          status: 403,
          headers: { "x-office-organisation": "proof-org" },
          json: { error: { code: "organisation_changed", message: "Property access was removed." } },
        });
        return;
      }
      pendingSearch = route;
      releaseSearch?.();
      return;
    }
    if (stage === "initial") {
      await fulfilOperation(route, { properties: [property("property-a", "Property A")], next: null });
      return;
    }
    pendingRefresh = route;
    releaseRefresh?.();
  });

  await page.goto("/account-proof#properties");
  await expect(page.getByRole("heading", { name: "Properties", exact: true })).toBeVisible();
  await expect(page.getByLabel("Search properties")).toBeVisible();
  await expect(page.getByRole("link", { name: /Property A/ })).toBeVisible();
  await page.getByRole("button", { name: "Gallery", exact: true }).click();
  const emptyGalleryCard = page.getByRole("link", { name: /Property A/ });
  await expect(emptyGalleryCard).toHaveClass(/property-card--no-image/u);
  const emptyGalleryMedia = await emptyGalleryCard.locator(".property-card__image").boundingBox();
  expect(emptyGalleryMedia?.height).toBeLessThanOrEqual(90);
  await page.getByRole("button", { name: "List", exact: true }).click();

  stage = "refresh";
  await page.getByRole("button", { name: "Search" }).click();
  await refreshStarted;
  await expect(page.getByText("Updating properties…")).toBeVisible();
  await expect(page.getByRole("link", { name: /Property A/ })).toBeVisible();
  await pendingRefresh?.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { result: { properties: [property("property-a", "Property A")], next: null } },
  });
  await expect(page.getByText("Updating properties…")).toHaveCount(0);

  await page.getByLabel("Search properties").fill("Property B");
  await page.getByRole("button", { name: "Search" }).click();
  await searchStarted;
  await expect(page.getByRole("heading", { name: "Properties", exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Loading properties…" })).toHaveCount(1);
  await expect(page.locator(".property-card--placeholder")).toHaveCount(24);
  await expect(page.getByRole("link", { name: /Property A/ })).toHaveCount(0);
  await pendingSearch?.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { result: { properties: [property("property-b", "Property B")], next: null } },
  });
  await expect(page.getByRole("link", { name: /Property B/ })).toBeVisible();
  await expect(page.locator(".property-card--placeholder")).toHaveCount(0);

  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Property access was removed." }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: /Property B/ })).toHaveCount(0);
});

test("directory access loss discards a settled detail prefetch before a deep link", async ({ page }) => {
  const cached = property("property-cache", "Cached property", 5);
  let directoryAccessLost = false;
  let workReads = 0;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (operation === "property.catalogue.list") {
      if (!directoryAccessLost) {
        await fulfilOperation(route, { properties: [cached], next: null });
      } else {
        await route.fulfill({
          status: 403,
          headers: { "x-office-organisation": "proof-org" },
          json: {
            error: {
              code: "organisation_changed",
              message: "Property access was removed.",
            },
          },
        });
      }
      return;
    }
    if (operation === "property.work.get") {
      workReads += 1;
      if (workReads === 1) {
        await fulfilOperation(route, {
          property: cached,
          instructions: [],
          selectedInstruction: null,
          counts: {},
        });
      } else {
        await route.fulfill({
          status: 403,
          headers: { "x-office-organisation": "proof-org" },
          json: {
            error: {
              code: "organisation_changed",
              message: "Property access was removed.",
            },
          },
        });
      }
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto("/account-proof#properties");
  const link = page.getByRole("link", { name: /Cached property/ });
  await expect(link).toBeVisible();
  await link.hover();
  await expect.poll(() => workReads).toBe(1);

  directoryAccessLost = true;
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Property access was removed." }).first()).toBeVisible();
  await expect(link).toHaveCount(0);

  await page.evaluate(() => {
    location.hash = "#properties/proof-org/property-cache/overview";
  });
  await expect.poll(() => workReads).toBeGreaterThan(1);
  await expect(page.getByRole("alert").filter({ hasText: "Property access was removed." }).first()).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Cached property" }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit property" })).toHaveCount(0);
});

test("opening a prefetched property preserves directory search, results and scroll", async ({ page }) => {
  const records = Array.from({ length: 24 }, (_, index) =>
    property(`property-${String(index + 1)}`, `Property ${String(index + 1)}`),
  );
  const opened = records.at(-1)!;
  let listReads = 0;
  const workReads = new Map<string, number>();
  let releaseWork: (() => void) | undefined;
  const workResponse = new Promise<void>((resolve) => {
    releaseWork = resolve;
  });
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (operation === "property.catalogue.list") {
      listReads += 1;
      await fulfilOperation(route, { properties: records, next: null });
      return;
    }
    if (operation === "property.work.get") {
      const body = route.request().postDataJSON() as {
        input?: { propertyId?: string };
      };
      const propertyId = body.input?.propertyId ?? "";
      workReads.set(propertyId, (workReads.get(propertyId) ?? 0) + 1);
      if (propertyId === opened.id) await workResponse;
      await fulfilOperation(route, {
        property: records.find((record) => record.id === propertyId) ?? opened,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto("/account-proof#properties");
  await page.getByLabel("Search properties").fill("kept search");
  const link = page.getByRole("link", { name: /Property 24/ });
  await expect(link).toBeVisible();
  const settledListReads = listReads;
  await link.scrollIntoViewIfNeeded();
  const directoryScroll = await page.evaluate(() => window.scrollY);
  expect(directoryScroll).toBeGreaterThan(0);
  await link.hover();
  await expect.poll(() => workReads.get(opened.id)).toBe(1);
  await link.click();
  await expect(page.getByRole("heading", { name: "Property 24" })).toBeVisible();
  await expect(
    page.getByText("Retrieving the latest property details…"),
  ).toBeVisible();
  releaseWork?.();
  await expect(
    page.getByText("Retrieving the latest property details…"),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Back to properties" }).click();
  await expect(page.getByLabel("Search properties")).toHaveValue("kept search");
  await expect(page.getByRole("link", { name: /Property 24/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect.poll(() => link.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.bottom > 0 && bounds.top < window.innerHeight;
  })).toBe(true);
  expect(listReads).toBe(settledListReads);
  expect(workReads.get(opened.id)).toBe(1);
});

test("a failed prefetched property revalidation stays read-only and can retry in place", async ({ page }) => {
  const preview = property("property-preview", "Preview only");
  let available = false;
  let detailReads = 0;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (operation === "property.catalogue.list") {
      await fulfilOperation(route, { properties: [preview], next: null });
      return;
    }
    if (operation === "property.work.get") {
      detailReads += 1;
      if (available) {
        await fulfilOperation(route, { property: preview, instructions: [], selectedInstruction: null, counts: {} });
        return;
      }
      await route.fulfill({
        status: 503,
        headers: { "x-office-organisation": "proof-org" },
        json: { error: "CRM unavailable" },
      });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto("/account-proof#properties");
  const link = page.getByRole("link", { name: /Preview only/ });
  await link.click();
  await expect(page.getByText("CRM unavailable")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Preview only" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit property" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Archive property" })).toHaveCount(0);
  const failedReads = detailReads;
  available = true;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Preview only" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit property" })).toBeVisible();
  expect(detailReads).toBeGreaterThan(failedReads);
});

test("detail access loss invalidates retained directory results and speculative reads", async ({ page }) => {
  const stale = property("property-revoked", "Revoked property");
  let listReads = 0;
  let accessRevoked = false;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (operation === "property.catalogue.list") {
      listReads += 1;
      if (!accessRevoked) {
        await fulfilOperation(route, { properties: [stale], next: null });
      } else {
        await route.fulfill({
          status: 403,
          headers: { "x-office-organisation": "proof-org" },
          json: {
            error: {
              code: "organisation_changed",
              message: "Property access was removed.",
            },
          },
        });
      }
      return;
    }
    if (operation === "property.work.get") {
      accessRevoked = true;
      await route.fulfill({
        status: 403,
        headers: { "x-office-organisation": "proof-org" },
        json: {
          error: {
            code: "organisation_changed",
            message: "Property access was removed.",
          },
        },
      });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto("/account-proof#properties");
  const link = page.getByRole("link", { name: /Revoked property/ });
  await expect(link).toBeVisible();
  const initialListReads = listReads;
  await link.hover();
  await link.click();
  await expect(page.getByRole("alert").filter({ hasText: "Property access was removed." }).first()).toBeVisible();
  await page.getByRole("button", { name: "Back to properties" }).click();
  await expect.poll(() => listReads).toBeGreaterThan(initialListReads);
  await expect(page.getByRole("link", { name: /Revoked property/ })).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "Property access was removed." }).first()).toBeVisible();
});

test("catalogue-only property controls use the authorised projection without generic CRM reads", async ({ page }, testInfo) => {
  const selected = instruction("instruction-catalogue", "sale");
  const base = property("property-catalogue", "Catalogue property", 7);
  const detail = {
    ...base,
    sourceUrl: "https://listings.example.test/catalogue-property",
    editor: {
      ...base.editor,
      instruction: instructionEditorProjection(selected),
    },
  };
  const catalogueProfile = {
    ...profile,
    crmScope: "catalogue_demo",
    crmPeopleEnabled: false,
  };
  const operations: string[] = [];
  const permitted = new Set(["property.catalogue.get", "brochure.list"]);
  const draftPdfUrl = `/api/crm/properties/${detail.id}/draft-pdf?workspace=proof-org&instructionId=${selected.id}`;
  let previewSource: unknown;
  await page.route("**/api/document-previews", async (route) => {
    previewSource = (route.request().postDataJSON() as { source: unknown }).source;
    await route.fulfill({ headers: { "x-office-organisation": "proof-org" }, json: {
      previewId: "preview-brochure", status: "ready", filename: "property-brochure.pdf", contentType: "application/pdf",
      converted: false, spreadsheetLayout: false, downloadUrl: draftPdfUrl,
      pageCount: 1, pages: [{ page: 1, width: 600, height: 800, url: "/preview-brochure.png", text: "Catalogue property brochure" }],
    } });
  });
  await page.route("**/preview-brochure.png", (route) => route.fulfill({
    contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB9sAAAAASUVORK5CYII=", "base64"),
  }));
  await page.route("**/api/me", (route) =>
    route.fulfill({ json: catalogueProfile }),
  );
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    operations.push(operation);
    if (!permitted.has(operation)) {
      await route.fulfill({
        status: 403,
        headers: { "x-office-organisation": "proof-org" },
        json: {
          error: {
            code: "forbidden",
            message: `Forbidden catalogue operation: ${operation}`,
          },
        },
      });
      return;
    }
    if (operation === "property.catalogue.get") {
      await fulfilOperation(route, { property: detail });
      return;
    }
    await fulfilOperation(route, { brochures: [], next: null });
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-catalogue/overview",
  );
  await expect(
    page.getByRole("heading", { name: "Catalogue property" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit property" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit property" })).toContainText("Edit");
  await expect(page.locator(".property-overview-grid")).toHaveClass(/property-overview-grid--without-photos/u);
  await expect(page.getByLabel("Property section")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Property work" })).toHaveCount(0);
  await expect(page.getByText("For sale", { exact: true })).toHaveCount(1);
  const view = page.getByRole("button", { name: "View brochure" });
  const more = page.locator("summary[aria-label='More brochure actions']");
  const download = page.getByRole("link", { name: "Download brochure" });
  await expect(view).toBeEnabled();
  await expect(download).toBeHidden();
  await more.press("Enter");
  await expect(download).toHaveAttribute("href", draftPdfUrl);
  await expect(page.getByRole("button", { name: "Regenerate brochure" })).toBeVisible();
  await download.press("Escape");
  await expect(more).toBeFocused();
  await expect(download).toBeHidden();
  await expect(page.getByRole("link", { name: "Open source listing" })).toHaveCount(0);
  await expect(page.getByText("Property PDF", { exact: true })).toHaveCount(0);
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const facts = page.locator('.property-overview-facts');
    await expect(facts).toHaveCSS('border-top-width', '0px');
    const title = await facts.getByRole('heading', { name: 'Property facts' }).boundingBox();
    const edit = await facts.getByRole('button', { name: 'Edit property' }).boundingBox();
    expect(title).not.toBeNull();
    expect(edit).not.toBeNull();
    expect(Math.abs((title?.y ?? 0) + (title?.height ?? 0) / 2 - (edit?.y ?? 0) - (edit?.height ?? 0) / 2)).toBeLessThan(2);
    expect(await page.locator('html').evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(width);
    if (width === 390 || width === 1440) await page.screenshot({ path: testInfo.outputPath(`property-overview-${String(width)}.png`), fullPage: true });
  }
  await expect(page.getByText("Brochure history")).toHaveCount(0);
  await expect(page.locator("iframe[title^='Brochure preview']")).toHaveCount(0);
  await view.click();
  const preview = page.getByRole("dialog", { name: "property-brochure.pdf" });
  await expect(preview).toBeVisible();
  await expect.poll(() => previewSource).toEqual({ owner: "crm-draft-brochure", propertyId: detail.id, instructionId: selected.id });
  await expect(preview.getByText("Page 1 of 1")).toBeVisible();
  await preview.getByRole("button", { name: "Close preview" }).click();
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Listing title")).toHaveValue("Catalogue property");
  await page.locator("html").evaluate(() => {
    location.hash = "#properties/proof-org/property-catalogue/work";
  });
  await expect(page.getByRole("heading", { name: "Work is unavailable" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open overview" })).toBeVisible();
  expect(operations).toContain("property.catalogue.get");
  expect(operations).toContain("brochure.list");
  expect(operations.every((operation) => permitted.has(operation))).toBe(true);
});

test("instruction mutations stay hidden until validation and recover against the latest revision", async ({ page }) => {
  const selected = instruction("instruction-guarded", "sale");
  const base = property("property-guarded", "Guarded property", 3);
  const revised = { ...selected, revision: selected.revision + 1 };
  const detail = (current: ReturnType<typeof instruction>) => ({
    ...base,
    editor: {
      ...base.editor,
      instruction: instructionEditorProjection(current),
    },
  });
  let releaseInstruction: (() => void) | undefined;
  const instructionResponse = new Promise<void>((resolve) => {
    releaseInstruction = resolve;
  });
  let workReads = 0;
  let instructionReads = 0;
  let retryPhase = false;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (operation === "property.work.get") {
      workReads += 1;
      const current = retryPhase ? revised : selected;
      await fulfilOperation(route, {
        property: detail(current),
        instructions: [current],
        selectedInstruction: current,
        counts: {},
      });
      return;
    }
    if (operation === "instruction.get") {
      instructionReads += 1;
      const retry = retryPhase;
      if (!retry) await instructionResponse;
      const current = retry ? revised : selected;
      await fulfilOperation(route, {
        ...instructionRecord(current, base.id),
        ...(!retry ? { revision: revised.revision } : {}),
      });
      return;
    }
    if (operation === "property.work.list") {
      await fulfilOperation(route, { items: [], next: null });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-guarded/instructions/instruction-guarded/work",
  );
  await expect(page.getByRole("heading", { name: "Guarded property" })).toBeVisible();
  await expect(page.getByText("Loading instruction controls…")).toBeVisible();
  await expect(page.getByText("Create task", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Record offer", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Start letting transaction", { exact: true })).toHaveCount(0);
  releaseInstruction?.();
  await expect(
    page.getByText("The CRM returned an invalid selected instruction."),
  ).toBeVisible();
  await expect(page.getByText("Create task", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Record offer", { exact: true })).toHaveCount(0);
  const previousWorkReads = workReads;
  const previousInstructionReads = instructionReads;
  retryPhase = true;
  await page.getByRole("button", { name: "Retry instruction controls" }).click();
  await expect(page.locator("summary").filter({ hasText: /^Create task$/u })).toBeVisible();
  await expect(page.locator("summary").filter({ hasText: /^Record offer$/u })).toBeVisible();
  expect(workReads).toBeGreaterThan(previousWorkReads);
  expect(instructionReads).toBeGreaterThan(previousInstructionReads);
});

test("a detail mutation refreshes the retained directory before return", async ({ page }) => {
  const current = property("property-archive", "Archive me", 2);
  let archived = false;
  let archiveInput: unknown;
  let listReads = 0;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    if (operation === "property.catalogue.list") {
      listReads += 1;
      await fulfilOperation(route, {
        properties: archived ? [] : [current],
        next: null,
      });
      return;
    }
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: archived
          ? { ...current, archivedAt: "2026-11-13T12:00:00.000Z" }
          : current,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "property.archive") {
      archiveInput = route.request().postDataJSON();
      archived = true;
      await fulfilOperation(route, {});
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    await fulfilOperation(route, {});
  });
  await page.goto("/account-proof#properties");
  await expect(page.getByRole("link", { name: /Archive me/ })).toBeVisible();
  const initialListReads = listReads;
  await page.getByRole("link", { name: /Archive me/ }).click();
  await page.getByRole("button", { name: "Archive property" }).click();
  const confirmation = page.getByRole("alertdialog", { name: "Archive property?" });
  await expect(confirmation).toBeVisible();
  expect(archived).toBe(false);
  await confirmation.getByRole("button", { name: "Archive property", exact: true }).click();
  await expect.poll(() => archived).toBe(true);
  expect(JSON.stringify(archiveInput)).toContain('"expectedRevision":2');
  await expect.poll(() => listReads).toBe(initialListReads + 1);
  await expect(page.getByRole("link", { name: /Archive me/ })).toHaveCount(0);
  await expect(page.getByText("No properties are available yet.")).toBeVisible();
});

test("archive explains a CRM eligibility block without sending a mutation", async ({ page }) => {
  const reason = "Set the listing status to inactive, withdrawn, sold or let before archiving this property.";
  const current = { ...property("property-blocked", "Active property", 2), archiveBlockedReason: reason };
  let archiveCalls = 0;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    if (operation === "property.archive") archiveCalls += 1;
    if (operation === "property.work.get") return fulfilOperation(route, { property: current, instructions: [], selectedInstruction: null, counts: {} });
    if (operation === "relationship.listFor") return fulfilOperation(route, { records: [], nextCursor: null });
    return fulfilOperation(route, {});
  });
  await page.goto("/account-proof#properties/proof-org/property-blocked/overview");
  await page.getByRole("button", { name: "Archive property" }).click();
  const dialog = page.getByRole("dialog", { name: "Cannot archive property" });
  await expect(dialog.getByText(reason)).toBeVisible();
  await dialog.getByRole("button", { name: "OK" }).click();
  expect(archiveCalls).toBe(0);
});

test("property history is lazy, paginated and keeps a failed earlier-page read recoverable", async ({ page }) => {
  const current = property("property-history", "History property", 3);
  let historyCalls = 0;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    if (operation === "property.work.get") return fulfilOperation(route, { property: current, instructions: [], selectedInstruction: null, counts: {} });
    if (operation === "relationship.listFor") return fulfilOperation(route, { records: [], nextCursor: null });
    if (operation === "record.history") {
      historyCalls += 1;
      const input = (route.request().postDataJSON() as { input: Record<string, unknown> }).input;
      expect(input).toMatchObject({ kind: "property", id: current.id, limit: 30 });
      if (historyCalls === 2) return route.fulfill({ status: 503, headers: { "x-office-organisation": "proof-org" }, json: { error: "History temporarily unavailable." } });
      return fulfilOperation(route, historyCalls === 1 ? { events: [{
        id: "history-1", source: "history", action: "updated", kind: "property", recordId: current.id,
        actor: "staff-1", at: "2026-11-14T09:30:00.000Z", details: { changes: [{ field: "details.bedrooms", before: 2, after: 3 }] },
      }], next: { at: "2026-11-14T09:30:00.000Z", id: "history-1" } } : { events: [{
        id: "history-0", source: "history", action: "created", kind: "property", recordId: current.id,
        actor: "staff-2", at: "2026-11-13T09:30:00.000Z", details: null,
      }], next: null });
    }
    return fulfilOperation(route, {});
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/account-proof#properties/proof-org/property-history/overview");
  await expect(page.getByText("Record history", { exact: true })).toBeVisible();
  expect(historyCalls).toBe(0);
  await page.getByText("Record history", { exact: true }).click();
  await expect(page.getByText("Details bedrooms", { exact: true })).toBeVisible();
  await expect(page.getByText("2 → 3", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Load earlier history" }).click();
  await expect(page.getByRole("alert")).toContainText("History temporarily unavailable.");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Created", { exact: true })).toBeVisible();
  expect(historyCalls).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: "/tmp/dsh-property-history-mobile.png", fullPage: true });
});

test("photo drag order and brochure selection are saved together", async ({ page }) => {
  const imageUrls = ["front", "kitchen", "garden"].map(name => `https://photos.example.test/${name}.svg`);
  const photos = imageUrls.map((url, index) => ({
    url, roomLabel: ["Front", "Kitchen", "Garden"][index],
    includeInBrochure: index !== 1, brochureEligible: true, archived: false,
  }));
  const archived = { url: "https://photos.example.test/old.svg", roomLabel: "Old", includeInBrochure: false, brochureEligible: true, archived: true };
  const detail = { ...property("property-photos", "Photo property", 4), primaryImageUrl: imageUrls[0], sourceMedia: photos, archivedPhotos: [archived] };
  let saved: Record<string, unknown> | undefined;
  await page.route("https://photos.example.test/**", route => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#6b8690"/><path d="M0 300L180 100 360 300 470 150 600 300V400H0Z" fill="#d9e2d5"/></svg>',
  }));
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    const body = route.request().postDataJSON() as { input?: Record<string, unknown> };
    if (operation === "property.work.get") return fulfilOperation(route, { property: detail, instructions: [], selectedInstruction: null, counts: {} });
    if (operation === "property.catalogue.get") return fulfilOperation(route, { property: detail });
    if (operation === "property.catalogue.photos.save") { saved = body.input; return fulfilOperation(route, {}); }
    if (operation === "relationship.listFor") return fulfilOperation(route, { records: [], nextCursor: null });
    return fulfilOperation(route, {});
  });
  await page.goto("/account-proof#properties/proof-org/property-photos/overview");
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(page.locator(".property-hero__media > img")).toHaveAttribute("src", imageUrls[0] ?? "");
  await expect(page.getByLabel("Property section")).toBeVisible();
  await expect(page.locator(".property-tabs")).toBeHidden();
  expect(await page.locator("html").evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(320);
  if (process.env.DSH_PHOTO_SCREENSHOT) await page.screenshot({ path: process.env.DSH_PHOTO_SCREENSHOT, fullPage: true });
  await page.locator(".property-hero__media > img").dispatchEvent("error");
  await expect(page.locator(".property-hero__media")).toHaveCount(0);
  await expect(page.locator(".property-toolbar")).not.toHaveClass(/property-toolbar--overlay/u);
  await page.setViewportSize({ width: 1280, height: 900 });
  const cards = page.locator(".property-photos").first().locator(".property-photo");
  await expect(cards).toHaveCount(3);
  const front = cards.filter({ has: page.getByAltText("Front") });
  await page.getByRole("button", { name: "Select brochure photos" }).click();
  const checkbox = front.getByRole("checkbox", { name: /brochure/iu });
  const photoBounds = await front.locator("img").boundingBox();
  const checkboxBounds = await checkbox.boundingBox();
  expect(photoBounds && checkboxBounds && checkboxBounds.x >= photoBounds.x && checkboxBounds.y >= photoBounds.y
    && checkboxBounds.x + checkboxBounds.width <= photoBounds.x + photoBounds.width
    && checkboxBounds.y + checkboxBounds.height <= photoBounds.y + photoBounds.height).toBe(true);
  await checkbox.uncheck();
  await expect(page.getByRole("button", { name: "View brochure" })).toBeDisabled();
  await page.getByRole("button", { name: "Reorder", exact: true }).click();
  const handle = front.getByRole("button", { name: "Drag Front to reorder" });
  const target = cards.filter({ has: page.getByAltText("Kitchen") });
  await handle.scrollIntoViewIfNeeded();
  const from = await handle.boundingBox();
  const to = await target.locator(".property-photo-media").boundingBox();
  if (!from || !to) throw new Error("Photo drag controls are not visible.");
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(cards.first()).toHaveAttribute("data-photo-url", imageUrls[1] ?? "");
  await expect(cards.nth(1)).toHaveAttribute("data-photo-url", imageUrls[0] ?? "");
  await expect(cards.nth(2)).toHaveAttribute("data-photo-url", imageUrls[2] ?? "");
  await page.getByRole("button", { name: "Move Front later" }).click();
  await expect(cards.nth(2)).toHaveAttribute("data-photo-url", imageUrls[0] ?? "");
  await page.getByRole("button", { name: "Move Front earlier" }).click();
  await expect(cards.nth(1)).toHaveAttribute("data-photo-url", imageUrls[0] ?? "");
  const gardenHandle = page.getByRole("button", { name: "Drag Garden to reorder" });
  const gardenBox = await gardenHandle.boundingBox();
  const frontBox = await front.locator(".property-photo-media").boundingBox();
  if (!gardenBox || !frontBox) throw new Error("Photo drag controls are not visible.");
  await page.mouse.move(gardenBox.x + gardenBox.width / 2, gardenBox.y + gardenBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(frontBox.x + frontBox.width / 2, frontBox.y + frontBox.height / 2, { steps: 5 });
  await page.mouse.move(gardenBox.x + gardenBox.width / 2, gardenBox.y + gardenBox.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(cards.nth(1)).toHaveAttribute("data-photo-url", imageUrls[0] ?? "");
  await expect(cards.nth(2)).toHaveAttribute("data-photo-url", imageUrls[2] ?? "");
  await page.getByRole("button", { name: "Save photo settings" }).click();
  await expect(page.getByRole("button", { name: "View brochure" })).toBeEnabled();
  await expect.poll(() => saved).toBeDefined();
  expect(saved).toMatchObject({ id: "property-photos", expectedRevision: 4, photos: [
    { url: imageUrls[1], includeInBrochure: false, archived: false },
    { url: imageUrls[0], includeInBrochure: false, archived: false },
    { url: imageUrls[2], includeInBrochure: true, archived: false },
    { url: archived.url, includeInBrochure: false, archived: true },
  ] });
});

test("guided property directory preserves search, workflow filters and cursor paging", async ({
  page,
}: {
  page: Page;
}, testInfo: TestInfo) => {
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        ...profile,
        crmScope: undefined,
        crmPeopleEnabled: false,
        estateAgents: { enabled: true },
      },
    }),
  );
  const requests: string[] = [];
  await page.route("**/api/estate-agents/properties*", async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.search);
    const common = {
      revision: 1,
      marketingType: "sale",
      status: "draft",
      factsStatus: "draft",
      facts: {},
      factSuggestions: [],
      factConflicts: [],
      category: "residential",
      isAuction: false,
      price: 500_000,
      priceQualifier: "Guide price",
      bedrooms: 3,
      bathrooms: 2,
      updatedAt: 1_794_326_400,
      workflow: {
        stage: "details",
        action: "Continue preparation",
        state: "preparation",
      },
    };
    const filtered =
      url.searchParams.get("q") === "Filtered" &&
      url.searchParams.get("category") === "commercial" &&
      url.searchParams.get("type") === "letting" &&
      url.searchParams.get("workflow") === "review";
    const emptyPage = url.searchParams.get("after") === "cursor-empty";
    const secondPage = url.searchParams.get("after") === "cursor-2";
    const properties = filtered
      ? [{ ...common, id: "property-filtered", address: "Filtered Quay", category: "commercial", marketingType: "letting", workflow: { stage: "campaign", action: "Review marketing", state: "review" } }]
      : emptyPage
        ? []
      : secondPage
        ? [{ ...common, id: "property-second", address: "2 Second Street" }]
        : [{ ...common, id: "property-first", address: "1 First Street" }];
    await route.fulfill({
      headers: { "x-office-organisation": "proof-org" },
      json: { properties, next: filtered || secondPage ? null : emptyPage ? "cursor-2" : "cursor-empty" },
    });
  });
  await page.route("**/api/estate-agents/brand", (route) => route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { versions: [], assets: [], jobs: [], activeBrandId: null },
  }));

  await page.goto("/account-proof#properties");

  await expect(page.getByRole("heading", { name: "Properties", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add property" })).toBeVisible();
  const list = page.getByRole("list", { name: "Properties" });
  await expect(list.getByText("1 First Street")).toBeVisible();
  await expect(list.getByText("Updated 10 Nov 2026")).toHaveCount(1);

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const filterDisclosure = page.locator("details.mk-filter-disclosure");
    if (!(await filterDisclosure.evaluate((element) => element.hasAttribute("open")))) {
      await filterDisclosure.locator("summary").click();
    }
    const geometry = await page.evaluate(() => {
      const fields = [...document.querySelectorAll<HTMLElement>(".mk-directory-search input,.mk-guided-property-filters select")]
        .map(element => ({ height: element.getBoundingClientRect().height, left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right }));
      const card = document.querySelector<HTMLElement>(".mk-list > li > a")?.getBoundingClientRect();
      const filterPanel = document.querySelector<HTMLElement>(".mk-guided-property-filters")?.getBoundingClientRect();
      const pagerButtons = [...document.querySelectorAll<HTMLElement>('nav[aria-label="Property pages"] button')]
        .map(element => element.getBoundingClientRect().height);
      const offenders = [...document.querySelectorAll<HTMLElement>("main *")].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.left < -0.5 || rect.right > innerWidth + 0.5;
      }).map(element => `${element.tagName.toLowerCase()}.${element.className}`);
      return {
        viewport: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        fields,
        card: card ? { left: card.left, right: card.right, width: card.width } : null,
        filterPanel: filterPanel ? { top: filterPanel.top, bottom: filterPanel.bottom } : null,
        pagerButtons,
        offenders,
      };
    });
    expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewport);
    expect(geometry.offenders).toEqual([]);
    expect(geometry.fields).toHaveLength(4);
    expect(geometry.fields.every(field => field.height >= 44 && field.left >= 0 && field.right <= geometry.viewport)).toBe(true);
    expect(geometry.filterPanel).not.toBeNull();
    expect(geometry.filterPanel?.top).toBeGreaterThanOrEqual(0);
    expect(geometry.filterPanel?.bottom).toBeLessThanOrEqual(844);
    expect(geometry.card).not.toBeNull();
    expect(geometry.card?.left).toBeGreaterThanOrEqual(0);
    expect(geometry.card?.right).toBeLessThanOrEqual(geometry.viewport);
    expect(geometry.card?.width).toBeGreaterThan(0);
    expect(geometry.pagerButtons).toHaveLength(2);
    expect(geometry.pagerButtons.every(height => height >= 44)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`guided-properties-${testInfo.project.name}-${String(width)}.png`), fullPage: true });
  }

  await page.getByLabel("Property category").selectOption("commercial");
  await page.getByLabel("Listing type").selectOption("letting");
  await page.getByLabel("Preparation status").selectOption("review");
  await expect(list.getByText("1 First Street")).toBeVisible();
  await page.clock.install({ time: new Date("2026-11-13T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-11-13T12:00:01Z"));
  await page.getByLabel("Search properties").fill("F");
  await page.clock.runFor(100);
  await page.getByLabel("Search properties").fill("Fi");
  await page.clock.runFor(100);
  await page.getByLabel("Search properties").fill("Filtered");
  await page.clock.runFor(249);
  // Keep the current directory visible while typing and send only the settled query.
  await expect(list.getByText("1 First Street")).toBeVisible();
  expect(requests.some(search => new URLSearchParams(search).has("q"))).toBe(false);
  await page.clock.runFor(1);
  await expect(list.getByText("Filtered Quay")).toBeVisible();
  expect(requests.map(search => new URLSearchParams(search).get("q")).filter(Boolean)).toEqual(["Filtered"]);
  await expect.poll(() => requests.some((search) => {
    const query = new URLSearchParams(search);
    return query.get("q") === "Filtered" && query.get("category") === "commercial" && query.get("type") === "letting" && query.get("workflow") === "review" && query.get("limit") === "24";
  })).toBe(true);

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(list.getByText("1 First Street")).toBeVisible();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("No properties were found on this page.", { exact: false })).toBeVisible();
  await expect(page.getByRole("heading", { name: "No matching properties" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Add your first property" })).toHaveCount(0);
  await expect(page.getByText("Page 2")).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous page" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Next page" })).toBeEnabled();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(list.getByText("2 Second Street")).toBeVisible();
  await expect(page.getByText("Page 3")).toBeVisible();
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(page.getByText("No properties were found on this page.", { exact: false })).toBeVisible();
  await expect(page.getByText("Page 2")).toBeVisible();
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(list.getByText("1 First Street")).toBeVisible();
  await page.getByRole("button", { name: "Agency brand" }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#agency-brand');
  await expect(page.getByRole("heading", { name: "Agency brand" })).toBeVisible();
});

test("agency owners can enable the existing estate workspace before the directory loads", async ({
  page,
}: {
  page: Page;
}) => {
  let enabled = false;
  let listRequests = 0;
  await page.route("**/api/me", (route) => route.fulfill({
    json: {
      ...profile,
      crmScope: undefined,
      crmPeopleEnabled: false,
      estateAgents: { enabled },
    },
  }));
  await page.route("**/api/estate-agents/enable", async (route) => {
    expect(route.request().method()).toBe("POST");
    enabled = true;
    await route.fulfill({ headers: { "x-office-organisation": "proof-org" }, json: { enabled: true } });
  });
  await page.route("**/api/estate-agents/properties*", async (route) => {
    listRequests += 1;
    await route.fulfill({
      headers: { "x-office-organisation": "proof-org" },
      json: { properties: [], next: null },
    });
  });

  await page.goto("/account-proof#properties");

  await expect(page.getByRole("heading", { name: "Set up your agency workspace" })).toBeVisible();
  expect(listRequests).toBe(0);
  await page.getByRole("button", { name: "Enable for this agency" }).click();
  await expect(page.getByRole("heading", { name: "Properties", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Add your first property" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up agency brand" })).toBeVisible();
  await expect.poll(() => listRequests).toBe(1);
});

test("agency members see the disabled-estate explanation without loading the directory", async ({
  page,
}: {
  page: Page;
}) => {
  await page.route("**/api/me", (route) => route.fulfill({
    json: {
      ...profile,
      crmScope: undefined,
      crmPeopleEnabled: false,
      organisations: [{ id: "proof-org", name: "Proof agency", role: "member" }],
      estateAgents: { enabled: false },
    },
  }));
  const estateRequests: string[] = [];
  await page.route("**/api/estate-agents/**", async (route) => {
    estateRequests.push(route.request().url());
    await route.abort();
  });

  await page.goto("/account-proof#properties");

  await expect(page.getByText("An agency owner or administrator needs to enable this workspace.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable for this agency" })).toHaveCount(0);
  expect(estateRequests).toEqual([]);
});

test("unauthorised property creation deep links fail closed", async ({
  page,
}: {
  page: Page;
}) => {
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        ...profile,
        agencyExperience: false,
        estateAgents: { enabled: true },
      },
    }),
  );
  const creationRequests: string[] = [];
  await page.route("**/api/estate-agents/**", async (route) => {
    creationRequests.push(route.request().url());
    await route.abort();
  });
  await page.route("**/api/drafts/**", async (route) => {
    creationRequests.push(route.request().url());
    await route.abort();
  });

  await page.goto("/account-proof#properties/new");

  await expect(
    page.getByRole("heading", { name: "Property creation unavailable" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Create property" })).toHaveCount(
    0,
  );
  expect(creationRequests).toEqual([]);
});

test("property navigation cannot carry A editor state into B", async ({
  page,
}: {
  page: Page;
}) => {
  const propertyA = property("property-a", "Property A");
  let propertyB = property("property-b", "Property B");
  let deferredB: Route | undefined;
  let resolveBRequest: () => void = () => undefined;
  const bRequested = new Promise<void>((resolve) => {
    resolveBRequest = resolve;
  });
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.work.get") {
      const id = body.input?.["propertyId"];
      if (id === "property-b") {
        deferredB = route;
        resolveBRequest();
        return;
      }
      await fulfilOperation(route, {
        property: propertyA,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    if (operation === "property.catalogue.edit") {
      expect(body.input?.["id"]).toBe("property-b");
      expect(JSON.stringify(body)).not.toContain("A unsaved secret");
      propertyB = {
        ...propertyB,
        revision: 2,
        title: "Property B saved",
      };
      await fulfilOperation(route, { property: propertyB });
      return;
    }
    if (operation === "property.catalogue.get") {
      expect(body.input?.["id"]).toBe("property-b");
      await fulfilOperation(route, { property: propertyB });
      return;
    }
    await fulfilOperation(route, {});
  });
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  const bDraftBodies: string[] = [];
  await page.route("**/api/drafts/*", async (route) => {
    if (route.request().url().includes("property-b"))
      bDraftBodies.push(route.request().postData() ?? "");
    await route.fulfill({
      status: 404,
      headers: { "x-office-organisation": "proof-org" },
      json: { error: "not_found" },
    });
  });

  await page.goto("/account-proof#properties/proof-org/property-a/overview");
  await expect(page.getByRole("heading", { name: "Property A" })).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  const title = page.getByLabel("Listing title");
  await expect(title).toHaveValue("Property A");
  await title.fill("A unsaved secret");

  await page.evaluate(() => {
    location.hash = "#properties/proof-org/property-b/overview";
  });
  await bRequested;
  await expect(page.getByRole("heading", { name: "Property details" })).toBeVisible();
  await expect(page.getByText("Loading property work…")).toBeVisible();
  await expect(page.getByText("A unsaved secret")).toHaveCount(0);
  await deferredB?.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: {
      result: {
        property: propertyB,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      },
    },
  });

  await expect(page.getByRole("heading", { name: "Property B" })).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  const bTitle = page.getByLabel("Listing title");
  await expect(bTitle).toHaveValue("Property B");
  await bTitle.fill("Property B saved");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(
    page.getByRole("heading", { name: "Property B saved" }),
  ).toBeVisible();
  expect(bDraftBodies.join("\n")).not.toContain("A unsaved secret");
});

test("property editor keeps imported tour evidence separate from explicit public tours", async ({
  page,
}: {
  page: Page;
}) => {
  const sourceTour = "https://legacy-tour.example/property-tour";
  const selectedTour =
    "https://www.youtube.com/embed/selected_123?rel=0";
  const canonicalTour = "https://www.youtube.com/embed/selected_123";
  const original = property("property-tours", "Tour property", 3);
  let current = {
    ...original,
    editor: {
      ...original.editor,
      sourceVirtualTours: [sourceTour],
      agencyVirtualTours: [] as string[],
    },
  };
  let savedChanges: Record<string, unknown> | undefined;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: current,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    if (operation === "property.catalogue.edit") {
      savedChanges = body.input?.["changes"] as Record<string, unknown>;
      current = {
        ...current,
        revision: 4,
        editor: {
          ...current.editor,
          agencyVirtualTours: [canonicalTour],
        },
      };
      await fulfilOperation(route, { property: current });
      return;
    }
    if (operation === "property.catalogue.get") {
      await fulfilOperation(route, { property: current });
      return;
    }
    await fulfilOperation(route, {});
  });
  await page.route("**/api/drafts/*", (route) =>
    route.fulfill({
      status: 404,
      headers: { "x-office-organisation": "proof-org" },
      json: { error: "not_found" },
    }),
  );

  await page.goto(
    "/account-proof#properties/proof-org/property-tours/overview",
  );
  await expect(page.getByRole("heading", { name: original.title })).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByRole("link", { name: new RegExp(sourceTour, "u") }))
    .toHaveAttribute("href", sourceTour);
  const publicTours = page.getByLabel(
    "Public virtual tours (one YouTube embed URL per line)",
  );
  await expect(publicTours).toHaveValue("");
  await publicTours.fill(selectedTour);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => savedChanges).toEqual({
    agencyVirtualTours: [canonicalTour],
  });
});

test("property editor requires an explicit reviewed public map selection", async ({
  page,
}: {
  page: Page;
}) => {
  const sourceMapLocation = {
    latitude: 53.349_59,
    longitude: -6.260_51,
  };
  const original = property("property-map", "Mapped property", 3);
  let current = {
    ...original,
    editor: {
      ...original.editor,
      sourceMapLocation,
      publicMapLocation: null as {
        latitude: number;
        longitude: number;
        precision: "exact" | "approximate";
      } | null,
    },
  };
  let savedChanges: Record<string, unknown> | undefined;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: current,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    if (operation === "property.catalogue.edit") {
      savedChanges = body.input?.["changes"] as Record<string, unknown>;
      const submittedMapLocation = savedChanges["publicMapLocation"] as
        | {
            latitude: number;
            longitude: number;
            precision: "exact" | "approximate";
          }
        | null;
      current = {
        ...current,
        revision: current.revision + 1,
        editor: {
          ...current.editor,
          publicMapLocation: submittedMapLocation,
        },
      };
      await fulfilOperation(route, { property: current });
      return;
    }
    if (operation === "property.catalogue.get") {
      await fulfilOperation(route, { property: current });
      return;
    }
    await fulfilOperation(route, {});
  });
  await page.route("**/api/drafts/*", (route) =>
    route.fulfill({
      status: 404,
      headers: { "x-office-organisation": "proof-org" },
      json: { error: "not_found" },
    }),
  );

  await page.goto("/account-proof#properties/proof-org/property-map/overview");
  await expect(page.getByRole("heading", { name: original.title })).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByText("53.34959, -6.26051")).toBeVisible();
  await expect(page.getByText("53.35, -6.26")).toBeVisible();
  await expect(page.getByRole("link", { name: /Inspect exact pin/u }))
    .toHaveAttribute(
      "href",
      "https://www.openstreetmap.org/?mlat=53.34959&mlon=-6.26051#map=18/53.34959/-6.26051",
    );
  const publicMap = page.getByLabel("Public map location");
  await expect(publicMap).toHaveValue("none");

  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("button", { name: "Edit property" })).toBeVisible();
  expect(savedChanges).toBeUndefined();

  await page.getByRole("button", { name: "Edit property" }).click();
  await page.getByLabel("Public map location").selectOption("approximate");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => savedChanges).toEqual({
    publicMapLocation: {
      latitude: 53.349_59,
      longitude: -6.260_51,
      precision: "approximate",
    },
  });

  await expect(page.getByRole("button", { name: "Edit property" })).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Public map location")).toHaveValue(
    "approximate",
  );
  await page.getByLabel("Public map location").selectOption("exact");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => savedChanges).toEqual({
    publicMapLocation: {
      latitude: 53.349_59,
      longitude: -6.260_51,
      precision: "exact",
    },
  });

  await expect(page.getByRole("button", { name: "Edit property" })).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Public map location")).toHaveValue("exact");
  await page.getByLabel("Public map location").selectOption("none");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => savedChanges).toEqual({
    publicMapLocation: null,
  });
});

test("property editor recovers and migrates legacy local and remote drafts", async ({
  page,
}: {
  page: Page;
}) => {
  const remoteProperty = property(
    "property-legacy-remote",
    "Remote legacy property",
    7,
  );
  const localProperty = property(
    "property-legacy-local",
    "Local legacy property",
    7,
  );
  const properties = new Map([
    [remoteProperty.id, remoteProperty],
    [localProperty.id, localProperty],
  ]);
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.work.get") {
      const selected = properties.get(String(body.input?.["propertyId"]));
      if (!selected) throw new Error("Unexpected property draft test request.");
      await fulfilOperation(route, {
        property: selected.id === remoteProperty.id
          ? {
              ...selected,
              editor: {
                ...selected.editor,
                sourceMapLocation: { latitude: 53.35, longitude: -6.26 },
                publicMapLocation: {
                  latitude: 53.35,
                  longitude: -6.26,
                  precision: "exact",
                },
              },
            }
          : selected,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    await fulfilOperation(route, {});
  });

  const remoteDraftId = `property-details:${remoteProperty.id}`;
  const localDraftId = `property-details:${localProperty.id}`;
  const legacyRemote = {
    data: propertyDraftData(remoteProperty, "Recovered remote title"),
    baseRevision: "7:0",
    revision: "legacy-remote-revision",
  };
  const migrated = new Map<
    string,
    {
      readonly data: Record<string, unknown>;
      readonly baseRevision: string | number | null;
      readonly revision: string;
    }
  >();
  await page.route("**/api/drafts/*", async (route) => {
    const id = decodeURIComponent(
      new URL(route.request().url()).pathname.slice("/api/drafts/".length),
    );
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as {
        data: Record<string, unknown>;
        baseRevision: string | number | null;
        writeId: string;
      };
      const saved = {
        data: body.data,
        baseRevision: body.baseRevision,
        revision: body.writeId,
      };
      migrated.set(id, saved);
      await route.fulfill({
        headers: { "x-office-organisation": "proof-org" },
        json: { draft: saved },
      });
      return;
    }
    const saved = migrated.get(id) ??
      (id === remoteDraftId ? legacyRemote : undefined);
    await route.fulfill({
      status: saved ? 200 : 404,
      headers: { "x-office-organisation": "proof-org" },
      json: saved ? { draft: saved } : { error: "not_found" },
    });
  });

  await page.goto(
    `/account-proof#properties/proof-org/${remoteProperty.id}/overview`,
  );
  await expect(
    page.getByRole("heading", { name: remoteProperty.title }),
  ).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.setItem(
      "dsh-office-private-drafts-v1",
      "legacy-test-replica",
    );
  });
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Listing title")).toHaveValue(
    "Recovered remote title",
  );
  await expect(page.getByLabel("Public map location")).toHaveValue("exact");
  await expect.poll(() => migrated.get(remoteDraftId)?.baseRevision).toBe("p:7");

  await page.evaluate((hash) => {
    location.hash = hash;
  }, `#properties/proof-org/${localProperty.id}/overview`);
  await expect(
    page.getByRole("heading", { name: localProperty.title }),
  ).toBeVisible();
  await page.evaluate(
    async ({ draftId, data }) => {
      await new Promise<void>((resolvePromise, reject) => {
        const open = indexedDB.open("dsh-office-private-drafts-v1", 1);
        open.onupgradeneeded = () => {
          open.result.createObjectStore("drafts");
        };
        open.onerror = () => {
          reject(open.error ?? new Error("IndexedDB setup failed."));
        };
        open.onsuccess = () => {
          const transaction = open.result.transaction("drafts", "readwrite");
          transaction.objectStore("drafts").put(
            {
              entry: {
                data,
                baseRevision: "7:0",
                writeId: "legacy-local-write",
                dirty: true,
              },
              pending: null,
              pendingRemoval: null,
              revision: null,
              savedAt: Date.now(),
            },
            ["proof-user", "proof-org", draftId, "legacy-test-replica"],
          );
          transaction.oncomplete = () => {
            open.result.close();
            resolvePromise();
          };
          transaction.onabort = () => {
            reject(
              transaction.error ?? new Error("IndexedDB setup failed."),
            );
          };
        };
      });
    },
    {
      draftId: localDraftId,
      data: propertyDraftData(localProperty, "Recovered local title"),
    },
  );
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Listing title")).toHaveValue(
    "Recovered local title",
  );
  await expect.poll(() => migrated.get(localDraftId)?.baseRevision).toBe("p:7");
});

test("property editor stays read-only until delayed draft recovery completes", async ({
  page,
}: {
  page: Page;
}) => {
  const original = property("property-delayed-draft", "Delayed draft property", 5);
  let current = original;
  let mutationCount = 0;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: current,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    if (operation === "property.catalogue.edit") {
      mutationCount += 1;
      expect(body.input?.["changes"]).toMatchObject({
        title: "Saved after draft recovery",
      });
      current = {
        ...original,
        revision: original.revision + 1,
        title: "Saved after draft recovery",
      };
      await fulfilOperation(route, { property: current });
      return;
    }
    if (operation === "property.catalogue.get") {
      await fulfilOperation(route, { property: current });
      return;
    }
    await fulfilOperation(route, {});
  });

  let delayedDraftRoute: Route | undefined;
  let resolveDraftRequest: () => void = () => undefined;
  const draftRequested = new Promise<void>((resolvePromise) => {
    resolveDraftRequest = resolvePromise;
  });
  await page.route("**/api/drafts/*", async (route) => {
    if (route.request().method() === "GET" && delayedDraftRoute === undefined) {
      delayedDraftRoute = route;
      resolveDraftRequest();
      return;
    }
    if (route.request().method() === "DELETE") {
      await route.fulfill({
        status: 204,
        headers: { "x-office-organisation": "proof-org" },
      });
      return;
    }
    const body = route.request().postDataJSON() as {
      data: Record<string, unknown>;
      baseRevision: string | number | null;
      writeId: string;
    };
    await route.fulfill({
      headers: { "x-office-organisation": "proof-org" },
      json: {
        draft: {
          data: body.data,
          baseRevision: body.baseRevision,
          revision: body.writeId,
        },
      },
    });
  });

  await page.goto(
    `/account-proof#properties/proof-org/${original.id}/overview`,
  );
  await expect(page.getByRole("heading", { name: original.title })).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  await draftRequested;

  const title = page.getByLabel("Listing title");
  const save = page.getByRole("button", { name: "Save changes" });
  await expect(page.getByText("Loading your private draft…")).toBeVisible();
  await expect(title).toBeDisabled();
  await expect(save).toBeDisabled();

  await delayedDraftRoute?.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: {
      draft: {
        data: propertyDraftData(original, "Recovered after delay"),
        baseRevision: "p:5",
        revision: "delayed-draft-revision",
      },
    },
  });

  await expect(title).toHaveValue("Recovered after delay");
  await expect(title).toBeEnabled();
  await expect(save).toBeEnabled();
  await expect(page.getByText("Loading your private draft…")).toHaveCount(0);
  await title.fill("Saved after draft recovery");
  await save.click();
  await expect(
    page.getByRole("heading", { name: "Saved after draft recovery" }),
  ).toBeVisible();
  expect(mutationCount).toBe(1);
});

test("archived property detail never mounts mutable marketing sources", async ({
  page,
}: {
  page: Page;
}) => {
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: { ...profile, estateAgents: { enabled: true, voiceEnabled: true } },
    }),
  );
  let estateRequests = 0;
  await page.route("**/api/estate-agents/**", async (route) => {
    estateRequests += 1;
    await route.abort();
  });
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const archived = {
      ...property("property-archived", "Archived property"),
      archivedAt: "2026-11-11T12:00:00.000Z",
      archiveBlockedReason: undefined,
    };
    const result =
      operation === "property.work.get"
        ? {
            property: archived,
            instructions: [],
            selectedInstruction: null,
            counts: {},
          }
        : operation === "brochure.list"
          ? { brochures: [], next: null }
          : {};
    await fulfilOperation(route, result);
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-archived/marketing",
  );
  await expect(
    page.getByRole("heading", { name: "Archived property" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Property facts" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Marketing", exact: true })).toHaveCount(0);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );
  expect(estateRequests).toBe(0);
});

test("brochure approval is reviewed and confirmed against the inspected revision", async ({
  page,
}: {
  page: Page;
}) => {
  const selectedProperty = property("property-brochure-approval", "Approval House", 6);
  const approvedOperations: string[] = [];
  await page.route("**/api/me", (route) =>
    route.fulfill({ json: { ...profile, estateAgents: { enabled: true, voiceEnabled: false } } }),
  );
  await page.route("**/api/estate-agents/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/estate-agents/status") {
      await route.fulfill({ json: { activeBrandId: "brand-1" } });
      return;
    }
    await route.fulfill({
      json: {
        property: {
          id: selectedProperty.id,
          address: selectedProperty.address,
          marketingType: "sale",
          status: "draft",
          factsStatus: "confirmed",
          facts: {},
          factSuggestions: [],
          factConflicts: [],
          revision: selectedProperty.revision,
        },
        assets: [],
        campaigns: [],
        campaignPage: { hasMore: false, nextCursor: null },
        jobs: [],
        history: [],
      },
    });
  });
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const result =
      operation === "property.work.get"
        ? { property: selectedProperty, instructions: [], selectedInstruction: null, counts: {} }
        : operation === "brochure.list"
          ? { brochures: [{ id: "brochure-ready", revision: 8, status: "ready", artifacts: [], snapshot: { source: {} } }], next: null }
          : operation === "brochure.options"
            ? { propertyRevision: selectedProperty.revision, source: { instructions: [] } }
            : operation === "brochure.approval.propose"
              ? { proposalId: "proposal-brochure", expiresAt: "2026-11-15T12:00:00.000Z" }
              : operation === "proposal.inspect"
                ? { payload: { revision: 8, artifactDigests: ["sha256:brochure"] } }
                : operation === "brochure.approve"
                  ? (approvedOperations.push(operation), { id: "brochure-ready", status: "approved" })
                  : {};
    await fulfilOperation(route, result);
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-brochure-approval/marketing",
  );
  await expect(page.getByRole("heading", { name: "Approval House" })).toBeVisible();
  await page.getByRole("button", { name: "Review brochure approval" }).click();
  await expect(page.getByRole("heading", { name: "Approval review" })).toBeVisible();
  await expect(page.getByText(/revision 8, 1 rendered artefact digest/u)).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Approve brochure" }).click();
  await expect(page.getByText("Brochure approved.")).toBeVisible();
  expect(approvedOperations).toEqual(["brochure.approve"]);
});

test("a successful letting mutation resets once and refreshes work", async ({
  page,
}: {
  page: Page;
}) => {
  const selected = instruction("instruction-letting", "letting");
  const selectedProperty = property("property-letting", "Letting property", 3);
  const detail = {
    ...selectedProperty,
    editor: {
      ...selectedProperty.editor,
      instruction: instructionEditorProjection(selected),
    },
  };
  let mutationCount = 0;
  let transactionListReads = 0;
  let started = false;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
      idempotencyKey?: string;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: detail,
        instructions: [selected],
        selectedInstruction: selected,
        counts: { transactions: started ? 1 : 0 },
      });
      return;
    }
    if (operation === "instruction.get") {
      await fulfilOperation(
        route,
        instructionRecord(selected, "property-letting"),
      );
      return;
    }
    if (operation === "property.work.list") {
      const collection = body.input?.["collection"];
      if (collection === "transactions") transactionListReads += 1;
      await fulfilOperation(route, {
        items:
          collection === "transactions" && started
            ? [
                {
                  id: "letting-transaction-1",
                  kind: "letting_transaction",
                  revision: 1,
                  updatedAt: "2026-11-12T12:05:00.000Z",
                  data: {
                    reference: "Letting transaction refreshed",
                    stage: "application",
                  },
                },
              ]
            : [],
        next: null,
      });
      return;
    }
    if (operation === "letting.start") {
      mutationCount += 1;
      expect(body.idempotencyKey).toMatch(/^letting:/u);
      started = true;
      await fulfilOperation(route, { id: "letting-transaction-1" });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-letting/instructions/instruction-letting/work",
  );
  await expect(
    page.getByRole("heading", { name: "Letting property" }),
  ).toBeVisible();
  const composer = page
    .locator("details.property-composer")
    .filter({ hasText: "Start letting transaction" });
  await composer.locator("summary").click();
  await composer.getByLabel("Landlord People IDs").fill("landlord-1");
  await composer.getByLabel("Tenant People IDs").fill("tenant-1");
  await composer.getByLabel("Agreed rent (€)").fill("2500");
  await composer.getByRole("checkbox").check();
  await composer
    .getByRole("button", { name: "Start letting transaction" })
    .click();

  await expect(composer.getByText("Letting transaction started.")).toBeVisible();
  await expect(composer.getByLabel("Landlord People IDs")).toHaveValue("");
  await expect(composer.getByLabel("Tenant People IDs")).toHaveValue("");
  await expect(composer.getByLabel("Agreed rent (€)")).toHaveValue("");
  await expect(page.getByText("Letting transaction refreshed")).toBeVisible();
  await expect(composer.locator('[role="alert"]')).toHaveCount(0);
  expect(mutationCount).toBe(1);
  expect(transactionListReads).toBeGreaterThanOrEqual(2);
});

test("starts a valuation draft with the selected property and instruction", async ({ page }) => {
  const detail = property("property-valuation-proof", "Valuation property");
  const selected = instruction("instruction-valuation-proof");
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "property.work.get") {
      await fulfilOperation(route, { property: detail, instructions: [selected], selectedInstruction: selected, counts: {} });
    } else if (operation === "instruction.get") {
      await fulfilOperation(route, instructionRecord(selected, detail.id));
    } else if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.route("**/api/workspace/launch", (route) => route.fulfill({
    json: { url: "/account-proof#properties" },
  }));

  await page.goto(`/account-proof#properties/proof-org/${detail.id}/instructions/${selected.id}/overview`);
  const launch = page.waitForRequest("**/api/workspace/launch");
  await page.getByRole("button", { name: "Start valuation" }).click();
  expect((await launch).postDataJSON()).toEqual({
    intent: "property",
    propertyId: detail.id,
    instructionId: selected.id,
    prompt: "/property-valuation",
  });
});

test("reviews and explicitly saves an off-file valuation enquiry from a private handoff", async ({ page }) => {
  const token = "aab9af0d-a615-4cf8-a19c-a6014ce6cc41";
  const prospect = {
    id: "prospect-proof", revision: 1, updatedAt: "2026-11-19T12:00:00.000Z",
    data: { status: "new", contactPartyId: null, propertyId: null, submittedProperty: { address: "4 Example Grove", eircode: null, propertyType: "House" } },
  };
  const view = { prospect, contact: null, property: null, instruction: null, nextFollowUp: null };
  let saves = 0;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/staff", (route) => route.fulfill({ headers: { "x-office-organisation": "proof-org" }, json: { staff: [] } }));
  await page.route(`**/api/workspace/valuation-enquiry-prefill/${token}`, (route) => route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { address: "4 Example Grove", eircode: null, propertyType: "House", purpose: "Sale appraisal", propertyId: null },
  }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "prospect.save") {
      saves += 1;
      expect(route.request().postDataJSON()).toMatchObject({
        input: {
          mode: "create", propertyId: null, valuationPurpose: "Sale appraisal", submittedProperty: { address: "4 Example Grove" },
          unresolvedIdentity: { displayName: "Pat Example" },
        },
        idempotencyKey: expect.any(String),
      });
      await fulfilOperation(route, view);
    } else if (operation === "prospect.get") await fulfilOperation(route, view);
    else if (operation === "valuation.case.list") await fulfilOperation(route, { cases: [], next: null });
    else await fulfilOperation(route, { properties: [], next: null });
  });

  await page.goto(`/account-proof#properties/prospects/new/${token}`);
  await expect(page.getByLabel("Submitted address")).toHaveValue("4 Example Grove");
  expect(saves).toBe(0);
  await page.getByLabel("Submitted name").fill("Pat Example");
  await page.getByRole("button", { name: "Save valuation enquiry" }).click();
  await expect(page.getByRole("heading", { name: "4 Example Grove" })).toBeVisible();
  expect(saves).toBe(1);
});

test("issues only the selected signed valuation version after explicit confirmation", async ({ page }) => {
  let issued = false;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/staff", (route) => route.fulfill({ headers: { "x-office-organisation": "proof-org" }, json: { staff: [{ id: "proof-user", name: "Valuer" }] } }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "valuation.case.get") {
      await fulfilOperation(route, {
        id: "case-proof", revision: issued ? 4 : 3, subjectLabel: "9 Example Road",
        data: { status: issued ? "issued" : "ready_to_issue", propertyId: null, purpose: "Secured lending", assignedValuerId: "proof-user", currentVersionId: "version-proof", issuedVersionId: issued ? "version-proof" : null },
      });
    } else if (operation === "valuation.version.list") {
      await fulfilOperation(route, [{
        id: "version-proof", revision: 2,
        data: { valuationId: "case-proof", status: issued ? "issued" : "ready_to_issue", ordinal: 1, effectiveDate: "2026-11-19", amountCents: 35_000_000, currency: "EUR", signedReportDocumentId: "report-proof" },
      }]);
    } else if (operation === "valuation.version.issue") {
      expect(route.request().postDataJSON()).toMatchObject({
        input: { valuationId: "case-proof", versionId: "version-proof", expectedCaseRevision: 3, expectedVersionRevision: 2 },
        idempotencyKey: expect.any(String),
      });
      issued = true;
      await fulfilOperation(route, {});
    } else await fulfilOperation(route, { properties: [], next: null });
  });

  await page.goto("/account-proof#properties/valuations/proof-org/case-proof");
  await page.getByRole("button", { name: "Issue this version" }).click();
  expect(issued).toBe(false);
  await page.getByRole("alertdialog").getByRole("button", { name: "Issue valuation" }).click();
  await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Issue this version" })).toHaveCount(0);
  expect(issued).toBe(true);
});

for (const reload of [false, true]) test(reload ? "resumes the pending signed report after reload" : "retains the report submission key and confirmed CRM snapshot on retry", async ({ page }) => {
  const snapshot = { propertyId: "property-proof", propertyRevision: 7, address: "8 Example Road", eircode: null, propertyType: "house", confirmedFacts: { tenure: "freehold" } };
  const pending = { filename: "signed-valuation.pdf", subjectSnapshot: snapshot, amountCents: -5000, currency: "EUR",
    interestValued: "Freehold", basis: "Market value", effectiveDate: "2026-11-19", reportDate: "2026-11-19", inspectionScope: "Desktop", amendmentReason: null };
  const submissionKeys: string[] = [];
  let submitted = false;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/staff", (route) => route.fulfill({ headers: { "x-office-organisation": "proof-org" }, json: { staff: [] } }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "valuation.case.get") {
      const resuming = reload && submissionKeys.length > 0 && !submitted;
      await fulfilOperation(route, {
        id: "case-proof", revision: submitted || resuming ? 4 : 3, subjectLabel: snapshot.address, subjectSnapshot: snapshot,
        pendingSubmission: resuming ? pending : null,
        data: { status: submitted ? "ready_to_issue" : "draft", propertyId: snapshot.propertyId, purpose: "Market value", assignedValuerId: "proof-user", currentVersionId: submitted ? "version-proof" : null },
      });
    } else if (operation === "valuation.version.list") {
      await fulfilOperation(route, submitted ? [{ id: "version-proof", revision: 2, data: { valuationId: "case-proof", status: "ready_to_issue", ordinal: 1, amountCents: -5000 } }] : []);
    } else if (operation === "valuation.version.submit") {
      const body = route.request().postDataJSON() as { idempotencyKey: string; input: Record<string, unknown> };
      expect(body.input).toMatchObject({ expectedCaseRevision: reload && submissionKeys.length ? 4 : 3, subjectSnapshot: snapshot, amountCents: -5000, filename: "signed-valuation.pdf" });
      submissionKeys.push(body.idempotencyKey);
      if (submissionKeys.length === 1) await route.fulfill({ status: 503, headers: { "x-office-organisation": "proof-org" }, json: { error: "Report storage is temporarily unavailable." } });
      else { submitted = true; await fulfilOperation(route, {}); }
    } else await fulfilOperation(route, { properties: [], next: null });
  });
  await page.goto("/account-proof#properties/valuations/proof-org/case-proof");
  await page.locator("summary").getByText("Submit signed report", { exact: true }).click();
  await page.getByLabel("Externally signed report").setInputFiles({ name: "signed-valuation.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\n%%EOF") });
  await page.getByLabel("Interest valued").fill("Freehold");
  await page.getByLabel("Basis of value").fill("Market value");
  await page.getByLabel("Effective date").fill("2026-11-19");
  await page.getByLabel("Report date").fill("2026-11-19");
  await page.getByLabel("Confirmed amount").fill("-50");
  await page.getByLabel("Inspection scope").fill("Desktop");
  await page.getByRole("checkbox", { name: "I confirm these details match the signed report." }).check();
  const submit = page.getByRole("button", { name: "Submit signed report" });
  await submit.click();
  await expect(page.getByRole("alert")).toHaveText("Report storage is temporarily unavailable.");
  if (reload) {
    await page.reload();
    await expect(page.getByText("CRM has saved the valuation details.", { exact: false })).toBeVisible();
    await page.getByLabel("Externally signed report").setInputFiles({ name: "signed-valuation.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\n%%EOF") });
    await page.getByRole("checkbox", { name: "I confirm these details match the signed report." }).check();
  }
  await submit.click();
  await expect(page.getByRole("button", { name: "Issue this version" })).toBeVisible();
  expect(submissionKeys).toHaveLength(2);
  if (reload) expect(submissionKeys[0]).not.toBe(submissionKeys[1]);
  else expect(submissionKeys[0]).toBe(submissionKeys[1]);
});

test("converts a qualified off-file prospect with explicit property creation", async ({ page }) => {
  let converted = false;
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/staff", (route) => route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { staff: [{ id: "proof-user", name: "Example Agent" }] },
  }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "prospect.get") {
      await fulfilOperation(route, {
        prospect: { id: "prospect-proof", revision: converted ? 5 : 4, data: {
          status: "qualified", contactPartyId: "client-proof", assignedAgentId: "proof-user",
          propertyId: converted ? "created-property" : null, instructionId: converted ? "created-instruction" : null,
          submittedProperty: { address: "2 Example Crescent", eircode: null, propertyType: "House" },
        } },
        contact: { id: "client-proof", kind: "person", name: "Example Owner" },
        property: null, nextFollowUp: null, instruction: converted ? { id: "created-instruction", status: "draft" } : null,
      });
    } else if (operation === "prospect.convert") {
      expect(route.request().postDataJSON()).toMatchObject({
        input: {
          id: "prospect-proof", expectedRevision: 4,
          property: { mode: "create", address: "2 Example Crescent", category: "residential" },
          instruction: { serviceType: "sale", saleMethod: "private_treaty", clientPartyIds: ["client-proof"], assignedAgentId: "proof-user" },
        },
        idempotencyKey: expect.any(String),
      });
      converted = true;
      await fulfilOperation(route, {});
    } else if (operation === "valuation.case.list") await fulfilOperation(route, { cases: [], next: null });
    else await fulfilOperation(route, { properties: [], next: null });
  });

  await page.goto("/account-proof#properties/prospects/proof-org/prospect-proof");
  await page.getByText("Convert to an instruction", { exact: true }).click();
  const conversion = page.locator("details.property-register-section").filter({ hasText: "Convert to an instruction" });
  await conversion.getByLabel("Property source").selectOption("create");
  await expect(conversion.getByLabel("Property address")).toHaveValue("2 Example Crescent");
  expect(converted).toBe(false);
  await conversion.getByRole("checkbox").check();
  await conversion.getByRole("button", { name: "Create draft instruction" }).click();
  await expect(page.getByText("Draft instruction created", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open instruction" })).toHaveAttribute("href", "#properties/proof-org/created-property/instructions/created-instruction/overview");
  expect(converted).toBe(true);
});

test("property-wide work and relationship pages remain reachable", async ({
  page,
}: {
  page: Page;
}) => {
  const selected = instruction("instruction-default");
  const detail = property("property-paged", "Paged property");
  const inconsistentProjection = {
    ...detail,
    editor: {
      ...detail.editor,
      instruction: instructionEditorProjection(selected),
    },
  };
  const relationship = (id: string, partyId: string, name: string) => ({
    relationship: {
      id,
      kind: "relationship",
      revision: 1,
      updatedAt: "2026-11-12T12:00:00.000Z",
      data: {
        role: "owner",
        effectiveFrom: null,
        effectiveTo: null,
      },
    },
    party: { id: partyId, name, archivedAt: null },
    target: null,
  });
  const task = (id: string, title: string) => ({
    id,
    kind: "task",
    revision: 1,
    updatedAt: "2026-11-12T12:00:00.000Z",
    data: { title, status: "open", linkedRecordKind: "property" },
  });
  const taskRequests: Record<string, unknown>[] = [];
  let taskPageAttempts = 0;

  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: inconsistentProjection,
        instructions: [selected],
        selectedInstruction: null,
        counts: { tasks: 2 },
      });
      return;
    }
    if (operation === "relationship.listFor") {
      const after = body.input?.["after"];
      await fulfilOperation(
        route,
        after === "relationship-next"
          ? {
              records: [relationship("relationship-2", "party-2", "Bob Owner")],
              nextCursor: null,
            }
          : {
              records: [relationship("relationship-1", "party-1", "Alice Owner")],
              nextCursor: "relationship-next",
            },
      );
      return;
    }
    if (operation === "property.work.list") {
      if (body.input?.["collection"] === "tasks") {
        taskRequests.push(body.input ?? {});
        if (
          body.input?.["after"] === "task-next" &&
          taskPageAttempts++ === 0
        ) {
          await route.fulfill({
            status: 500,
            headers: { "x-office-organisation": "proof-org" },
            json: { error: "The next page could not load." },
          });
          return;
        }
        await fulfilOperation(
          route,
          body.input?.["after"] === "task-next"
            ? { items: [task("task-2", "Second page task")], next: null }
            : { items: [task("task-1", "First page task")], next: "task-next" },
        );
      } else {
        await fulfilOperation(route, { items: [], next: null });
      }
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto("/account-proof#properties/proof-org/property-paged/overview");

  const propertyContext = page.locator("details.property-context");
  await expect(propertyContext).not.toHaveAttribute("open");
  await propertyContext.locator("summary").click();
  await expect(page.getByLabel("Instruction")).toHaveValue("");
  await expect(page.getByText("Alice Owner", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Load more people" }).click();
  await expect(page.getByText("Bob Owner", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Create instruction" }).click();
  await expect(page.getByLabel(/Bob Owner/)).toBeVisible();

  const workSectionSelect = page.getByLabel("Property section");
  if (await workSectionSelect.isVisible()) {
    await workSectionSelect.selectOption("work");
  } else {
    await page.locator(".property-tabs button").filter({ hasText: "Work" }).click();
  }
  await expect(page.getByText("First page task", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Load more tasks" }).click();
  await expect(page.getByText("First page task", { exact: true })).toBeVisible();
  await expect(page.getByText("The next page could not load.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Load more tasks" })).toBeVisible();
  await page.getByRole("button", { name: "Load more tasks" }).click();
  await expect(page.getByText("Second page task", { exact: true })).toBeVisible();
  expect(taskRequests.length).toBeGreaterThanOrEqual(3);
  expect(taskRequests.every((input) => input["instructionId"] === undefined)).toBe(true);
  expect(taskRequests.at(-1)?.["after"]).toBe("task-next");
});

test("party searches discard stale selections and relationship retries retain their mutation identity", async ({
  page,
}: {
  page: Page;
}) => {
  const selected = instruction("instruction-party");
  const selectedProperty = property("property-party", "Party property");
  const detail = {
    ...selectedProperty,
    editor: {
      ...selectedProperty.editor,
      instruction: instructionEditorProjection(selected),
    },
  };
  const relationshipAttempts: Array<{
    readonly input: Record<string, unknown> | undefined;
    readonly key: string | undefined;
  }> = [];
  let releaseSlowSearch: (() => void) | undefined;
  let markSlowSearchStarted: (() => void) | undefined;
  const slowSearchStarted = new Promise<void>((resolve) => {
    markSlowSearchStarted = resolve;
  });
  const slowSearchReleased = new Promise<void>((resolve) => {
    releaseSlowSearch = resolve;
  });
  let savedOfferingParty: unknown;
  let savedOfferEvidence: unknown;

  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
      idempotencyKey?: string;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: detail,
        instructions: [selected],
        selectedInstruction: selected,
        counts: {},
      });
      return;
    }
    if (operation === "instruction.get") {
      await fulfilOperation(route, instructionRecord(selected, detail.id));
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    if (operation === "property.work.list") {
      await fulfilOperation(route, body.input?.["collection"] === "documents" ? {
        items: [{
          id: "document-offer-email",
          revision: 1,
          kind: "document",
          updatedAt: "2026-11-13T11:30:00.000Z",
          data: { filename: "Offer email.pdf", status: "shared" },
        }],
        next: null,
      } : { items: [], next: null });
      return;
    }
    if (operation === "party.search") {
      const query = String(body.input?.["query"] ?? "");
      if (query === "Slow") {
        markSlowSearchStarted?.();
        await slowSearchReleased;
      }
      await fulfilOperation(route, [
        { id: `person-${query.toLowerCase()}`, data: { displayName: `${query} Person` } },
      ]);
      return;
    }
    if (operation === "relationship.people.create") {
      relationshipAttempts.push({
        input: body.input,
        key: body.idempotencyKey,
      });
      if (relationshipAttempts.length === 1) {
        await route.fulfill({
          status: 503,
          headers: { "x-office-organisation": "proof-org" },
          json: { error: "The relationship result is uncertain." },
        });
      } else {
        await fulfilOperation(route, { id: "relationship-created" });
      }
      return;
    }
    if (operation === "offer.create") {
      const data = body.input?.["data"] as Record<string, unknown> | undefined;
      savedOfferingParty = data?.["offeringPartyId"];
      savedOfferEvidence = (data?.["original"] as Record<string, unknown> | undefined)?.["evidenceDocumentIds"];
      await fulfilOperation(route, { id: "offer-created" });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-party/instructions/instruction-party/overview",
  );
  await expect(page.getByRole("heading", { name: "Party property" })).toBeVisible();

  const relationships = page
    .locator("section.property-panel")
    .filter({ has: page.getByRole("heading", { name: "People" }) });
  await relationships.getByRole("button", { name: "Link contact" }).click();
  await relationships.getByLabel("Search People").fill("Client");
  await relationships.getByRole("button", { name: "Search" }).click();
  await relationships.getByRole("button", { name: "Client Person" }).click();
  await relationships.getByLabel("Role").selectOption("owner");
  await relationships.getByRole("button", { name: "Add relationship" }).click();
  await expect(relationships.getByText("The relationship result is uncertain.")).toBeVisible();
  await relationships.getByRole("button", { name: "Add relationship" }).click();
  await expect.poll(() => relationshipAttempts.length).toBe(2);
  expect(relationshipAttempts[1]).toEqual(relationshipAttempts[0]);
  expect(relationshipAttempts[0]?.key).toMatch(/^relationship:/u);

  await page.getByRole("button", { name: "Log offer" }).click();
  const offer = page
    .locator("details.property-composer")
    .filter({ hasText: "Record offer" });
  await expect(offer).toHaveAttribute("open", "");
  await expect(offer.getByLabel("Received at")).toHaveValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u);
  await expect(offer.getByLabel("Channel")).toHaveValue("Phone");
  await offer.getByLabel("Offering party").fill("Slow");
  await offer.getByRole("button", { name: "Search People" }).click();
  await slowSearchStarted;
  await offer.getByLabel("Offering party").fill("Fast");
  await offer.getByRole("button", { name: "Search People" }).click();
  await expect(offer.getByRole("button", { name: "Fast Person" })).toBeVisible();
  releaseSlowSearch?.();
  await expect(offer.getByRole("button", { name: "Slow Person" })).toHaveCount(0);

  await offer.getByRole("button", { name: "Fast Person" }).click();
  await expect(offer.getByText(/Offering party: Fast Person/u)).toBeVisible();
  await offer.getByLabel("Offering party").fill("Final");
  await expect(offer.getByText(/Offering party: Fast Person/u)).toHaveCount(0);
  await offer.getByRole("button", { name: "Search People" }).click();
  await offer.getByRole("button", { name: "Final Person" }).click();
  await offer.getByLabel("Amount (€)").fill("510000");
  await offer.getByLabel("Received at").fill("2026-11-13T12:00");
  await offer.getByLabel("Channel").selectOption("Email");
  const evidence = offer.getByRole("group", { name: "Evidence documents" });
  await expect(evidence.getByText("document-offer-email", { exact: true })).toHaveCount(0);
  await evidence.getByRole("checkbox", { name: /Offer email\.pdf/u }).check();
  await offer.getByRole("checkbox", { name: /I confirm this offer/u }).check();
  await offer.getByRole("button", { name: "Record offer" }).click();
  await expect.poll(() => savedOfferingParty).toBe("person-final");
  await expect.poll(() => savedOfferEvidence).toEqual(["document-offer-email"]);
});

test("relationship updates suppress duplicate submissions and retain retry identity", async ({
  page,
}: {
  page: Page;
}) => {
  const selected = instruction("instruction-relationship-update");
  const baseProperty = property("property-relationship-update", "Relationship property");
  const detail = {
    ...baseProperty,
    editor: {
      ...baseProperty.editor,
      instruction: instructionEditorProjection(selected),
    },
  };
  const relationshipRecord = (revision: number) => ({
    relationship: {
      id: "relationship-update-1",
      kind: "relationship",
      revision,
      updatedAt: "2026-11-16T09:00:00.000Z",
      data: {
        fromPartyId: "party-owner-1",
        targetKind: "property",
        targetId: detail.id,
        role: "owner",
        effectiveFrom: "2026-01-01",
        effectiveTo: revision >= 5 ? "2026-11-16" : null,
        capacity: revision >= 4 ? "Power of attorney" : null,
        authorityEvidenceDocumentIds: [],
        ownershipShareBasisPoints: 5000,
      },
    },
    party: { id: "party-owner-1", name: "Alice Owner", archivedAt: null },
    target: null,
  });
  let committedRevision = 3;
  let servedRevision = 3;
  const editAttempts: Array<{
    readonly input: Record<string, unknown> | undefined;
    readonly key: string | undefined;
  }> = [];
  const endAttempts: Array<{
    readonly input: Record<string, unknown> | undefined;
    readonly key: string | undefined;
  }> = [];
  let markEditStarted: (() => void) | undefined;
  const editStarted = new Promise<void>((resolve) => { markEditStarted = resolve; });
  let releaseEdit: (() => void) | undefined;
  const editReleased = new Promise<void>((resolve) => { releaseEdit = resolve; });
  let markEndStarted: (() => void) | undefined;
  const endStarted = new Promise<void>((resolve) => { markEndStarted = resolve; });
  let releaseEnd: (() => void) | undefined;
  const endReleased = new Promise<void>((resolve) => { releaseEnd = resolve; });
  let relationshipReads = 0;
  let markRefreshStarted: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
  let releaseRefresh: (() => void) | undefined;
  const refreshReleased = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let delayNextRelationshipRefresh = false;
  let refreshFailureInjected = false;

  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
      idempotencyKey?: string;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: detail,
        instructions: [selected],
        selectedInstruction: selected,
        counts: {},
      });
      return;
    }
    if (operation === "instruction.get") {
      await fulfilOperation(route, instructionRecord(selected, detail.id));
      return;
    }
    if (operation === "relationship.listFor") {
      relationshipReads += 1;
      if (delayNextRelationshipRefresh && !refreshFailureInjected) {
        delayNextRelationshipRefresh = false;
        refreshFailureInjected = true;
        markRefreshStarted?.();
        await refreshReleased;
        await route.fulfill({
          status: 503,
          headers: { "x-office-organisation": "proof-org" },
          json: { error: "The refreshed relationship could not load." },
        });
        return;
      }
      await fulfilOperation(route, { records: [relationshipRecord(servedRevision)], nextCursor: null });
      return;
    }
    if (operation === "relationship.people.update") {
      const data = body.input?.["data"] as Record<string, unknown> | undefined;
      const attempts = data?.["effectiveTo"] ? endAttempts : editAttempts;
      attempts.push({ input: body.input, key: body.idempotencyKey });
      if (attempts.length === 1) {
        if (attempts === editAttempts) {
          markEditStarted?.();
          await editReleased;
        } else {
          markEndStarted?.();
          await endReleased;
        }
        await route.fulfill({
          status: 503,
          headers: { "x-office-organisation": "proof-org" },
          json: { error: "The relationship result is uncertain." },
        });
      } else {
        committedRevision = attempts === editAttempts ? 4 : 5;
        if (attempts === editAttempts) delayNextRelationshipRefresh = true;
        await fulfilOperation(route, { id: "relationship-update-1" });
      }
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-relationship-update/instructions/instruction-relationship-update/overview",
  );
  await expect(page.getByRole("heading", { name: "Relationship property" })).toBeVisible();
  const relationships = page
    .locator("section.property-panel")
    .filter({ has: page.getByRole("heading", { name: "People" }) });
  await relationships.locator("summary").filter({ hasText: /^Edit$/u }).click();
  await relationships.getByLabel("Capacity or context").fill("Power of attorney");
  const save = relationships.getByRole("button", { name: "Save relationship" });
  await save.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await editStarted;
  expect(editAttempts).toHaveLength(1);
  await expect(save).toBeDisabled();
  releaseEdit?.();
  await expect(relationships.getByText("The relationship result is uncertain.")).toBeVisible();
  await save.click();
  await expect.poll(() => editAttempts.length).toBe(2);
  expect(editAttempts[1]).toEqual(editAttempts[0]);
  expect(editAttempts[0]?.key).toMatch(/^relationship:/u);

  const end = relationships.getByRole("button", { name: "End", exact: true });
  await refreshStarted;
  await expect(save).toBeDisabled();
  await expect(end).toBeDisabled();
  releaseRefresh?.();
  await expect(relationships.getByText("The refreshed relationship could not load.")).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(end).toBeDisabled();
  const failedRefreshReads = relationshipReads;
  await relationships.getByRole("button", { name: "Retry loading relationships" }).click();
  await expect.poll(() => relationshipReads).toBeGreaterThan(failedRefreshReads);
  await expect(relationships.getByText("Saved, but the updated relationship has not loaded yet. Retry or load more people.")).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(end).toBeDisabled();
  servedRevision = committedRevision;
  const staleRefreshReads = relationshipReads;
  await relationships.getByRole("button", { name: "Retry loading relationships" }).click();
  await expect.poll(() => relationshipReads).toBeGreaterThan(staleRefreshReads);
  await expect(save).toBeEnabled();
  await expect(end).toBeEnabled();

  await end.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await endStarted;
  expect(endAttempts).toHaveLength(1);
  await expect(end).toBeDisabled();
  releaseEnd?.();
  await expect(relationships.getByText("The relationship result is uncertain.")).toBeVisible();
  const readsBeforeEndRetry = relationshipReads;
  await end.click();
  await expect.poll(() => endAttempts.length).toBe(2);
  expect(endAttempts[1]).toEqual(endAttempts[0]);
  expect(endAttempts[0]?.key).toMatch(/^relationship:/u);
  await expect.poll(() => relationshipReads).toBeGreaterThan(readsBeforeEndRetry);
  await expect(relationships.getByText("Saved, but the updated relationship has not loaded yet. Retry or load more people.")).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(end).toBeDisabled();
  servedRevision = committedRevision;
  const staleEndRefreshReads = relationshipReads;
  await relationships.getByRole("button", { name: "Retry loading relationships" }).click();
  await expect.poll(() => relationshipReads).toBeGreaterThan(staleEndRefreshReads);
  await expect(save).toBeEnabled();
  await expect(relationships.getByRole("button", { name: "End", exact: true })).toHaveCount(0);
});

test("old instruction drafts preserve the current website publication setting", async ({ page }: { page: Page }) => {
  const selected = instruction("instruction-published");
  const base = property("property-published", "Published property", 7);
  const detail = {
    ...base,
    editor: { ...base.editor, instruction: { ...instructionEditorProjection(selected), websiteEnabled: true } },
  };
  let changes: Record<string, unknown> | undefined;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    const body = route.request().postDataJSON() as { input?: Record<string, unknown> };
    if (operation === "property.work.get") return fulfilOperation(route, {
      property: detail, instructions: [selected], selectedInstruction: selected, counts: {},
    });
    if (operation === "instruction.get") return fulfilOperation(route, instructionRecord(selected, base.id));
    if (operation === "property.catalogue.edit") {
      changes = body.input?.["changes"] as Record<string, unknown>;
      return route.fulfill({ status: 503, json: { error: "Test stops after capturing the edit" } });
    }
    if (operation === "relationship.listFor") return fulfilOperation(route, { records: [], nextCursor: null });
    return fulfilOperation(route, {});
  });
  const draft = propertyDraftData(base, "Recovered published property");
  draft.values.amount = "500000";
  draft.values.qualifier = "Guide";
  await page.route("**/api/drafts/*", route => route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { draft: { data: draft, baseRevision: "p:7:i:21:instruction-published:r:4", revision: "old-draft" } },
  }));
  await page.goto(`/account-proof#properties/proof-org/${base.id}/instructions/${selected.id}/overview`);
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Listing title")).toHaveValue("Recovered published property");
  await expect(page.getByLabel("Consumer website")).toHaveValue("enabled");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => changes).toBeDefined();
  expect(changes).toMatchObject({ title: "Recovered published property" });
  expect(changes).not.toHaveProperty("websiteEnabled");
});

test("equal-revision instructions never share property editor drafts", async ({
  page,
}: {
  page: Page;
}) => {
  const first = instruction("instruction-1");
  const second = instruction("instruction-2");
  const selectedProperty = (selected: ReturnType<typeof instruction>) => {
    const shared = property("property-shared", "Shared property", 7);
    return {
      ...shared,
      editor: {
        ...shared.editor,
        instruction: instructionEditorProjection(selected),
      },
    };
  };
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
    };
    if (operation === "property.work.get") {
      const selected =
        body.input?.["instructionId"] === second.id ? second : first;
      await fulfilOperation(route, {
        property: selectedProperty(selected),
        instructions: [first, second],
        selectedInstruction: selected,
        counts: {},
      });
      return;
    }
    if (operation === "instruction.get") {
      const id = String(body.input?.["id"] ?? "");
      const selected = id === second.id ? second : first;
      await fulfilOperation(
        route,
        instructionRecord(selected, "property-shared"),
      );
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, { records: [], nextCursor: null });
      return;
    }
    await fulfilOperation(route, {});
  });

  const drafts = new Map<
    string,
    {
      readonly data: Record<string, unknown>;
      readonly baseRevision: string | number | null;
      readonly revision: string;
    }
  >();
  const requestedDraftIds: string[] = [];
  let resolveFirstSync: () => void = () => undefined;
  const firstSynced = new Promise<void>((resolve) => {
    resolveFirstSync = resolve;
  });
  await page.route("**/api/drafts/*", async (route) => {
    const url = new URL(route.request().url());
    const id = decodeURIComponent(url.pathname.slice("/api/drafts/".length));
    requestedDraftIds.push(id);
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as {
        data: Record<string, unknown>;
        baseRevision: string | number | null;
        writeId: string;
      };
      const saved = {
        data: body.data,
        baseRevision: body.baseRevision,
        revision: body.writeId,
      };
      drafts.set(id, saved);
      if (JSON.stringify(body.data).includes("Instruction one secret"))
        resolveFirstSync();
      await route.fulfill({
        headers: { "x-office-organisation": "proof-org" },
        json: { draft: saved },
      });
      return;
    }
    const saved = drafts.get(id);
    await route.fulfill({
      status: saved ? 200 : 404,
      headers: { "x-office-organisation": "proof-org" },
      json: saved ? { draft: saved } : { error: "not_found" },
    });
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-shared/instructions/instruction-1/overview",
  );
  await expect(
    page.getByRole("heading", { name: "Shared property" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Asking price (€)")).toHaveValue("500000");
  const firstCopy = page.getByLabel("Listing copy");
  await expect(firstCopy).toHaveValue("Shared property description");
  await firstCopy.fill("Instruction one secret");
  await firstSynced;

  await page.evaluate(() => {
    location.hash =
      "#properties/proof-org/property-shared/instructions/instruction-2/overview";
  });
  await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/instruction-2\/overview$/u);
  await expect(
    page.getByRole("combobox", { name: "Instruction", exact: true }),
  ).toHaveValue("instruction-2");
  await expect(
    page.getByRole("heading", { name: "Shared property" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Edit property" }).click();
  await expect(page.getByLabel("Asking price (€)")).toHaveValue("500000");
  await expect
    .poll(() =>
      requestedDraftIds.includes(
        "property-details:instruction:instruction-2",
      ),
    )
    .toBe(true);
  await expect(page.getByLabel("Listing copy")).toHaveValue(
    "Shared property description",
  );

  expect(requestedDraftIds).toContain(
    "property-details:instruction:instruction-1",
  );
  expect(requestedDraftIds).toContain(
    "property-details:instruction:instruction-2",
  );
  expect(requestedDraftIds).not.toContain("property-details:property-shared");
});

test.describe("Dublin local property deadlines", () => {
  test.use({ timezoneId: "Europe/Dublin" });

  test("unrelated task and offer edits preserve exact instants across DST", async ({
    page,
  }: {
    page: Page;
  }) => {
    const selected = instruction("instruction-dates");
    const selectedProperty = property("property-dates", "Deadline property", 5);
    const detail = {
      ...selectedProperty,
      editor: {
        ...selectedProperty.editor,
        instruction: instructionEditorProjection(selected),
      },
    };
    const deadlines = [
      {
        id: "summer",
        title: "Summer task",
        iso: "2026-07-15T09:00:37.000Z",
        local: "2026-07-15T10:00",
      },
      {
        id: "winter",
        title: "Winter task",
        iso: "2026-01-15T09:00:42.000Z",
        local: "2026-01-15T09:00",
      },
      {
        id: "overlap",
        title: "Overlap task",
        iso: "2026-10-25T01:30:45.000Z",
        local: "2026-10-25T01:30",
      },
    ] as const;
    const taskRecords = deadlines.map((deadline) => ({
      id: `task-${deadline.id}`,
      kind: "task",
      revision: 2,
      updatedAt: "2026-11-12T12:00:00.000Z",
      data: {
        title: deadline.title,
        description: null,
        assignedTo: null,
        dueAt: deadline.iso,
        status: "open",
        linkedRecordKind: "instruction",
        linkedRecordId: selected.id,
      },
    }));
    const offerDeadlines = deadlines.slice(0, 2);
    const offerRecords = offerDeadlines.map((deadline, index) => ({
      id: `offer-${deadline.id}`,
      kind: "offer",
      revision: 3,
      updatedAt: "2026-11-12T12:00:00.000Z",
      data: {
        instructionId: selected.id,
        offeringPartyId: `buyer-${String(index + 1)}`,
        receivedAt: "2026-11-10T12:00:00.000Z",
        receivedChannel: "email",
        receivingStaffId: "proof-user",
        original: {
          amountCents: 50_000_000,
          conditions: [],
          expiresAt: deadline.iso,
          recordedAt: "2026-11-10T12:00:00.000Z",
          recordedBy: "proof-user",
          evidenceDocumentIds: [],
        },
        amendments: [],
        writtenAcknowledgements: [],
        clientNotifications: [],
        state: "received",
        stateHistory: [
          {
            state: "received",
            at: "2026-11-10T12:00:00.000Z",
            by: "proof-user",
            reason: null,
          },
        ],
      },
    }));
    const savedTaskDeadlines = new Map<string, unknown>();
    const savedOfferDeadlines = new Map<string, unknown>();
    let taskCreateCount = 0;
    await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
    await page.route("**/api/crm/operations/*", async (route) => {
      const operation = decodeURIComponent(
        new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
      );
      const body = route.request().postDataJSON() as {
        input?: Record<string, unknown>;
      };
      if (operation === "property.work.get") {
        await fulfilOperation(route, {
          property: detail,
          instructions: [selected],
          selectedInstruction: selected,
          counts: { tasks: taskRecords.length, offers: offerRecords.length },
        });
        return;
      }
      if (operation === "instruction.get") {
        await fulfilOperation(
          route,
          instructionRecord(selected, "property-dates"),
        );
        return;
      }
      if (operation === "property.work.list") {
        const collection = body.input?.["collection"];
        await fulfilOperation(route, {
          items:
            collection === "tasks"
              ? taskRecords
              : collection === "offers"
                ? offerRecords
                : [],
          next: null,
        });
        return;
      }
      if (operation === "task.update") {
        const data = body.input?.["data"] as
          | Record<string, unknown>
          | undefined;
        savedTaskDeadlines.set(String(body.input?.["id"]), data?.["dueAt"]);
        await fulfilOperation(route, {});
        return;
      }
      if (operation === "task.create") {
        taskCreateCount += 1;
        await fulfilOperation(route, {});
        return;
      }
      if (operation === "offer.amend") {
        const amendment = body.input?.["amendment"] as
          | Record<string, unknown>
          | undefined;
        savedOfferDeadlines.set(
          String(body.input?.["id"]),
          amendment?.["expiresAt"],
        );
        await fulfilOperation(route, {});
        return;
      }
      await fulfilOperation(route, {});
    });

    await page.goto(
      "/account-proof#properties/proof-org/property-dates/instructions/instruction-dates/work",
    );
    await expect(
      page.getByRole("heading", { name: "Deadline property" }),
    ).toBeVisible();

    for (const deadline of deadlines) {
      const task = page
        .locator("section.property-panel")
        .filter({ has: page.getByRole("heading", { name: "Tasks" }) })
        .locator("li")
        .filter({ hasText: deadline.title });
      await task.locator("summary").click();
      await expect(task.getByLabel("Due")).toHaveValue(deadline.local);
      await task.getByRole("button", { name: "Save changes" }).click();
      await expect
        .poll(() => savedTaskDeadlines.get(`task-${deadline.id}`))
        .toBe(deadline.iso);
    }

    for (const [index, deadline] of offerDeadlines.entries()) {
      const offer = page
        .locator("section.property-panel")
        .filter({ has: page.getByRole("heading", { name: "Offers" }) })
        .locator("li")
        .nth(index);
      await offer.locator("summary").click();
      const amendment = offer
        .getByRole("heading", { name: "Record amended terms" })
        .locator("..");
      await expect(amendment.getByLabel("Expires")).toHaveValue(
        deadline.local,
      );
      await amendment.getByRole("checkbox").check();
      await amendment.getByRole("button", { name: "Record amendment" }).click();
      await expect
        .poll(() => savedOfferDeadlines.get(`offer-${deadline.id}`))
        .toBe(deadline.iso);
    }

    const createTask = page
      .locator("details.property-composer")
      .filter({ hasText: "Create task" });
    await createTask.locator("summary").click();
    await createTask.getByLabel("Title").fill("Invalid DST task");
    await createTask.getByLabel("Due").fill("2026-03-29T01:30");
    await createTask.getByRole("button", { name: "Create task" }).click();
    await expect(
      createTask.getByText("Choose a valid local date and time."),
    ).toBeVisible();
    expect(taskCreateCount).toBe(0);
  });
});

test("creates a proposed open viewing and schedules it only after real calendar confirmation", async ({
  page,
}: {
  page: Page;
}) => {
  const selected = instruction("instruction-viewing");
  const selectedProperty = property("property-viewing", "Viewing property", 5);
  const detail = {
    ...selectedProperty,
    editor: {
      ...selectedProperty.editor,
      instruction: instructionEditorProjection(selected),
    },
  };
  let viewing: Record<string, unknown> | undefined;
  let createInput: Record<string, unknown> | undefined;
  let proposalInput: Record<string, unknown> | undefined;
  let confirmationInput: Record<string, unknown> | undefined;
  const confirmationKeys: string[] = [];
  let connectionStatusRequests = 0;
  const mockCalendarRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/calendar-mock")) {
      mockCalendarRequests.push(request.url());
    }
  });
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/viewings/*/publication", route => route.fulfill({
    status: 409,
    headers: { "x-office-organisation": "proof-org" },
    json: { error: "This viewing cannot appear on the consumer website." },
  }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
      idempotencyKey?: string;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: detail,
        instructions: [selected],
        selectedInstruction: selected,
        counts: { viewings: viewing ? 1 : 0 },
      });
      return;
    }
    if (operation === "instruction.get") {
      await fulfilOperation(
        route,
        instructionRecord(selected, selectedProperty.id),
      );
      return;
    }
    if (operation === "property.work.list") {
      const secondViewing = viewing ? {
        id: "viewing-2",
        revision: 1,
        kind: "viewing",
        updatedAt: "2026-11-15T15:01:00.000Z",
        data: {
          title: "Second open viewing",
          status: "proposed",
          startAt: "2026-11-21T10:00:00.000Z",
          endAt: "2026-11-21T10:30:00.000Z",
          groupOrOpenViewing: true,
        },
      } : undefined;
      await fulfilOperation(route, {
        items: body.input?.["collection"] === "viewings" && viewing
          ? [viewing, secondViewing]
          : [],
        next: null,
      });
      return;
    }
    if (operation === "record.create") {
      createInput = body.input;
      const data = body.input?.["data"] as Record<string, unknown>;
      viewing = {
        id: "viewing-1",
        revision: 1,
        kind: "viewing",
        updatedAt: "2026-11-15T15:00:00.000Z",
        data: { ...data, title: "Main open viewing", publicOpenViewing: { published: false, publishedAt: null, publishedBy: null } },
      };
      await fulfilOperation(route, viewing);
      return;
    }
    if (operation === "integration.connection.status") {
      connectionStatusRequests += 1;
      await fulfilOperation(route, { connections: [
        {
          id: "google-connection",
          provider: "google",
          status: "connected",
          capabilities: ["calendar.write"],
          calendarIds: ["primary"],
        },
        {
          id: "google-connection-two",
          provider: "google",
          status: "connected",
          capabilities: ["calendar.write"],
          calendarIds: ["primary"],
        },
      ] });
      return;
    }
    if (operation === "calendar.propose") {
      proposalInput = body.input;
      await fulfilOperation(route, {
        proposalId: "calendar-proposal-1",
        expiresAt: "2026-11-15T15:10:00.000Z",
        preview: {
          action: "create",
          organiser: { provider: "google", connectionId: "google-connection", calendarId: "primary" },
          title: "Provider-confirmed open viewing",
          location: "Provider-confirmed location",
          start: "2026-11-20T11:00:00.000Z",
          end: "2026-11-20T11:30:00.000Z",
          timezone: "Europe/Dublin",
          attendees: [],
          notificationRecipients: [],
          externalNotifications: false,
          notificationBehaviour: "No external invitations will be sent.",
        },
      });
      return;
    }
    if (operation === "calendar.confirm") {
      confirmationInput = body.input;
      confirmationKeys.push(body.idempotencyKey ?? "");
      if (confirmationKeys.length === 1) {
        await route.fulfill({ status: 503, json: { error: "Response lost; retry confirmation." } });
        return;
      }
      if (viewing) {
        viewing = {
          ...viewing,
          revision: 2,
          data: {
            ...(viewing["data"] as Record<string, unknown>),
            status: "scheduled",
          },
        };
      }
      await fulfilOperation(route, { providerEventId: "provider-event-1" });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-viewing/instructions/instruction-viewing/work",
  );
  const composer = page.locator("details.property-composer").filter({
    has: page.getByText("Create open viewing", { exact: true }),
  });
  await composer.locator("summary").click();
  await composer.getByLabel("Starts (Dublin)").fill("2026-11-20T10:00");
  await composer.getByLabel("Ends (Dublin)").fill("2026-11-20T10:30");
  await composer.getByRole("button", { name: "Create proposed viewing" }).click();
  await expect.poll(() => createInput).toMatchObject({
    kind: "viewing",
    data: {
      propertyId: "property-viewing",
      instructionId: "instruction-viewing",
      assignedAgentId: "proof-user",
      startAt: "2026-11-20T10:00:00.000Z",
      endAt: "2026-11-20T10:30:00.000Z",
      timezone: "Europe/Dublin",
      groupOrOpenViewing: true,
      status: "proposed",
    },
  });

  await expect(composer.getByLabel("Organiser calendar").locator("option")).toHaveText([
    "Google · primary · connection google-connection",
    "Google · primary · connection google-connection-two",
  ]);
  expect(connectionStatusRequests).toBe(1);
  await expect.poll(() => proposalInput).toMatchObject({
    action: "create",
    appointmentId: "viewing-1",
    organiser: { provider: "google", connectionId: "google-connection", calendarId: "primary" },
    appointmentRevision: 1,
    attendees: [],
  });
  const confirmation = composer.locator(".calendar-confirmation");
  await expect(confirmation.getByRole("heading", { name: "Review & confirm provider event" })).toBeVisible();
  await expect(confirmation.getByText("Google · primary · connection google-connection", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("Provider-confirmed open viewing", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("Provider-confirmed location", { exact: true })).toBeVisible();
  await expect(confirmation.getByText(/20 Nov 2026.*11:00.*Dublin time/u)).toBeVisible();
  await expect(confirmation.getByText(/20 Nov 2026.*11:30.*Dublin time/u)).toBeVisible();
  await expect(confirmation.locator("div").filter({ hasText: "Attendees" })
    .getByText("0", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("0 · None", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("No external invitations will be sent.")).toBeVisible();
  await composer.getByRole("button", { name: "Confirm calendar booking" }).click();
  await expect.poll(() => confirmationInput).toEqual({
    proposalId: "calendar-proposal-1",
  });
  await expect(composer.getByText("Response lost; retry confirmation.")).toBeVisible();
  await composer.getByRole("button", { name: "Confirm calendar booking" }).click();
  const viewingItem = page
    .locator("section.property-panel")
    .filter({ has: page.getByRole("heading", { name: "Viewings" }) })
    .locator("li")
    .filter({ hasText: "Main open viewing" });
  await expect(viewingItem.getByText(/Booked through the CRM calendar workflow/u)).toBeVisible();
  await viewingItem.getByText("Website publication", { exact: true }).click();
  await viewingItem.getByRole("checkbox").check();
  await viewingItem.getByRole("button", { name: "Publish open viewing" }).click();
  await expect(viewingItem.getByRole("alert").filter({
    hasText: "This viewing cannot appear on the consumer website.",
  })).toBeVisible();
  expect(confirmationKeys).toEqual(["viewing-calendar-confirm:calendar-proposal-1", "viewing-calendar-confirm:calendar-proposal-1"]);
  expect(mockCalendarRequests).toEqual([]);
});
