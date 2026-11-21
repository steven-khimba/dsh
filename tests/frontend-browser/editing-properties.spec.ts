import {
  expect,
  type Page,
  type Route,
  type TestInfo,
} from "@playwright/test";
import { test } from "./embedded-office.js";
import {
  fulfilOperation,
  profile,
  property,
} from "./properties-test-support.js";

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

