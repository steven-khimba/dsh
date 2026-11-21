import {
  expect,
  test as browserTest,
  type Page,
  type Route,
} from "@playwright/test";
import { test } from "./embedded-office.js";
import {
  fulfilOperation,
  instruction,
  instructionEditorProjection,
  instructionRecord,
  profile,
  property,
} from "./properties-test-support.js";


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
