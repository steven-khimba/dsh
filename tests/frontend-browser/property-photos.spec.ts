import { expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { test } from "./embedded-office.js";

const labels = [
  "Front exterior",
  "Garden",
  "Living room",
  "Kitchen",
  "Bedroom",
  "Bathroom",
];
async function captureProperty(page: Page, width: number) {
  if (process.env["DSH_CAPTURE_PROPERTIES"] !== "1" || ![390, 1440].includes(width))
    return;
  await mkdir("/tmp/dsh-property-redesign", { recursive: true });
  await page.screenshot({
    path: `/tmp/dsh-property-redesign/property-${String(width)}.png`,
    fullPage: true,
  });
}
async function installGallery(
  page: Page,
  {
    archivedProperty = false,
    estateEnabled = false,
    failSave = false,
    photoLabels = labels,
  }: {
    readonly archivedProperty?: boolean;
    readonly estateEnabled?: boolean;
    readonly failSave?: boolean;
    readonly photoLabels?: readonly string[];
  } = {},
) {
  const photo = (label: string, index: number) => ({
    url: `https://photos.example.test/${String(index)}.svg`,
    roomLabel: label,
    includeInBrochure: index < 4,
    brochureEligible: true,
    archived: false,
  });
  const detail = {
    id: "photo-property",
    revision: 4,
    title: "Photo property",
    address: "Photo property, Dublin",
    category: "residential",
    subtype: "house",
    bedrooms: 3,
    bathrooms: 2,
    priceDisplay: "€500,000",
    marketingType: "sale",
    status: "for_sale",
    primaryImageUrl: photoLabels.length ? "https://photos.example.test/0.svg" : null,
    sourceUrl: null,
    archivedAt: archivedProperty ? "2026-11-14T09:00:00Z" : null,
    archivedPhotos: [],
    sourceMedia: photoLabels.map(photo),
  };
  const writes: Array<{
    input: Record<string, unknown>;
    key: string | undefined;
  }> = [];
  await page.route("https://photos.example.test/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#dbe5e1"/><rect y="300" width="600" height="100" fill="#829987"/><path d="M110 305V170l190-105 190 105v135Z" fill="#f7f1e6"/><path d="m75 185 225-125 225 125-22 37L300 108 97 222Z" fill="#516b62"/><rect x="265" y="220" width="70" height="85" fill="#9c765c"/><rect x="155" y="205" width="65" height="55" fill="#8db1bd"/><rect x="380" y="205" width="65" height="55" fill="#8db1bd"/></svg>',
    }),
  );
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        user: { id: "proof-user", email: "proof@example.test" },
        organisationId: "proof-org",
        organisations: [
          { id: "proof-org", name: "Proof agency", role: "owner" },
        ],
        agencyExperience: true,
        crmScope: "full",
        crmPeopleEnabled: true,
        ...(estateEnabled ? { estateAgents: { enabled: true } } : {}),
      },
    }),
  );
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input: Record<string, unknown>;
      idempotencyKey?: string;
    };
    const respond = (result: unknown) =>
      route.fulfill({
        headers: { "x-office-organisation": "proof-org" },
        json: { result },
      });
    if (operation === "property.work.get")
      return respond({
        property: detail,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
    if (operation === "property.catalogue.get")
      return respond({ property: detail });
    if (operation === "property.catalogue.photos.save") {
      writes.push({ input: body.input, key: body.idempotencyKey });
      if (failSave)
        return route.fulfill({
          status: 503,
          headers: { "x-office-organisation": "proof-org" },
          json: { error: "Photo save unavailable" },
        });
      return respond({});
    }
    return respond({ records: [], nextCursor: null, brochures: [] });
  });
  await page.goto(
    "/account-proof#properties/proof-org/photo-property/overview",
  );
  const gallery = page.getByRole("region", {
    name: "Property photos",
    exact: true,
  });
  await expect(gallery.locator(".property-photo")).toHaveCount(photoLabels.length);
  return { gallery, writes };
}

test("empty property photos do not link to the removed Marketing section", async ({ page }) => {
  const { gallery } = await installGallery(page, {
    estateEnabled: true,
    photoLabels: [],
  });
  await expect(gallery.getByText("No property photos recorded.")).toBeVisible();
  await expect(gallery.getByRole("button", { name: "Open Sources" })).toHaveCount(0);
});

test("photo filters, options and cover selection preserve one explicit revisioned save", async ({
  page,
}) => {
  const { gallery, writes } = await installGallery(page);
  await expect(gallery.getByText("Saved", { exact: true })).toHaveCount(0);
  const filters = gallery.getByRole("group", { name: "Photo filters" });
  await expect(
    filters.getByRole("button", { name: "All 6", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(gallery.getByRole("checkbox")).toHaveCount(0);
  await expect(
    gallery
      .locator(".property-photo")
      .first()
      .getByText("Brochure cover", { exact: true }),
  ).toBeVisible();
  await gallery
    .getByRole("button", { name: "Select brochure photos" })
    .click();
  const gardenSelection = gallery.getByRole("checkbox", { name: "Include Garden in brochure" });
  await gardenSelection.focus();
  await page.keyboard.press("Space");
  await expect(gardenSelection).not.toBeChecked();
  await gallery.getByText("Garden", { exact: true }).click();
  await expect(gardenSelection).not.toBeChecked();
  await gardenSelection.check();
  await filters
    .getByRole("button", { name: "Brochure 4", exact: true })
    .click();
  await expect(gallery.locator(".property-photo")).toHaveCount(4);
  await expect(gallery.getByRole("checkbox")).toHaveCount(0);
  await expect(
    filters.getByRole("button", { name: "Archived 0", exact: true }),
  ).toHaveCount(0);
  await filters.getByRole("button", { name: "All 6", exact: true }).click();

  await gallery
    .getByRole("button", { name: "More actions for Bedroom" })
    .click();
  const options = page.getByRole("dialog", { name: "Photo options" });
  await options.getByLabel("Room label").fill("Main bedroom");
  await options.getByRole("button", { name: "Apply label" }).click();
  await expect(
    gallery.getByText("Main bedroom", { exact: true }),
  ).toBeVisible();
  await gallery
    .getByRole("button", { name: "More actions for Main bedroom" })
    .click();
  await options.getByRole("button", { name: "Use as cover" }).click();
  await expect(gallery.locator(".property-photo").first()).toContainText(
    "Main bedroom",
  );
  await expect(
    gallery
      .locator(".property-photo")
      .first()
      .getByText("Brochure cover", { exact: true }),
  ).toBeVisible();
  await gallery
    .getByRole("button", { name: "More actions for Bathroom" })
    .click();
  await options.getByRole("button", { name: "Archive photo" }).click();
  await expect(
    filters.getByRole("button", { name: "All 5", exact: true }),
  ).toBeVisible();
  await filters
    .getByRole("button", { name: "Archived 1", exact: true })
    .click();
  await expect(gallery.locator(".property-photo")).toHaveCount(1);
  await gallery
    .getByRole("button", { name: "More actions for Bathroom" })
    .click();
  await options.getByRole("button", { name: "Restore photo" }).click();
  await expect(
    filters.getByRole("button", { name: "All 6", exact: true }),
  ).toBeVisible();
  await expect(
    filters.getByRole("button", { name: "Archived 1", exact: true }),
  ).toHaveCount(0);
  await expect(gallery.locator(".property-photo")).toHaveCount(6);
  expect(writes).toHaveLength(0);
  await gallery.getByRole("button", { name: "Save photo settings" }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]?.input).toMatchObject({
    id: "photo-property",
    expectedRevision: 4,
    photos: [
      { roomLabel: "Main bedroom", includeInBrochure: true, archived: false },
      ...["Front exterior", "Garden", "Living room", "Kitchen"].map(
        (roomLabel) => ({
          roomLabel,
          includeInBrochure: true,
          archived: false,
        }),
      ),
      { roomLabel: "Bathroom", includeInBrochure: false, archived: false },
    ],
  });
});

test("failed photo saves retain edits and the exact retry identity", async ({
  page,
}) => {
  const { gallery, writes } = await installGallery(page, { failSave: true });
  await gallery
    .getByRole("button", { name: "Select brochure photos" })
    .click();
  await gallery
    .getByRole("checkbox", { name: "Include Garden in brochure" })
    .uncheck();
  await gallery.getByRole("button", { name: "Save photo settings" }).click();
  await expect(gallery.getByRole("alert")).toBeVisible();
  await gallery.getByRole("button", { name: "Save photo settings" }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[0]?.key).toMatch(/^property-photos:/u);
  expect(writes[1]).toEqual(writes[0]);
  await expect(
    gallery.getByRole("checkbox", { name: "Include Garden in brochure" }),
  ).not.toBeChecked();
  await expect(
    gallery.getByText("Unsaved changes", { exact: true }),
  ).toBeVisible();
});

test("photo gallery uses compact rows on phones and a two-column gallery when space permits", async ({
  page,
}) => {
  const { gallery } = await installGallery(page);
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const cards = gallery.locator(".property-photo");
    const first = await cards.nth(0).boundingBox(),
      second = await cards.nth(1).boundingBox();
    expect(first && second).toBeTruthy();
    const columns = await gallery
      .locator(".property-photos")
      .evaluate(
        (element) =>
          getComputedStyle(element).gridTemplateColumns.split(" ").length,
      );
    if (width <= 620) {
      expect(Math.abs((first?.y ?? 0) - (second?.y ?? 0))).toBeGreaterThan(1);
      expect(columns).toBe(1);
      expect(first?.height).toBeGreaterThanOrEqual(104);
      await expect(cards.first().getByRole("button", { name: "More actions for Front exterior" })).toHaveCSS("min-height", "44px");
    } else {
      expect(Math.abs((first?.y ?? 0) - (second?.y ?? 0))).toBeLessThan(1);
      expect(columns).toBe(2);
    }
    const facts = await page.locator(".property-overview-facts").boundingBox();
    const galleryBox = await gallery.boundingBox();
    if (width > 980) {
      expect(facts && galleryBox && galleryBox.x > facts.x && Math.abs(galleryBox.y - facts.y) < 2).toBe(true);
    } else {
      expect(facts && galleryBox && galleryBox.y >= facts.y + facts.height).toBe(true);
    }
    expect(
      await gallery.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await captureProperty(page, width);
  }
});

test("an archived property keeps photo settings read-only", async ({
  page,
}) => {
  const { gallery, writes } = await installGallery(page, {
    archivedProperty: true,
  });
  await expect(gallery.getByRole("checkbox")).toHaveCount(0);
  await expect(
    gallery.getByRole("button", { name: "Reorder", exact: true }),
  ).toHaveCount(0);
  await gallery
    .getByRole("button", { name: "More actions for Front exterior" })
    .click();
  const options = page.getByRole("dialog", { name: "Photo options" });
  await expect(options.getByLabel("Room label")).toBeDisabled();
  await expect(
    options.getByRole("button", { name: "Archive photo" }),
  ).toBeDisabled();
  expect(writes).toHaveLength(0);
});

test("a single photo keeps only its real label and essential controls visible", async ({
  page,
}, testInfo) => {
  const { gallery, writes } = await installGallery(page, { photoLabels: [""] });
  const image = gallery.locator(".property-photo img");
  await expect(image).toHaveJSProperty("complete", true);
  await expect(gallery).toHaveClass(/property-photos-panel--single/u);
  await expect(gallery.getByRole("group", { name: "Photo filters" })).toHaveCount(0);
  await expect(gallery.getByRole("button", { name: "Reorder", exact: true })).toHaveCount(0);
  await expect(gallery.getByRole("checkbox")).toHaveCount(0);
  await expect(
    gallery.getByRole("button", { name: "Select brochure photos" }),
  ).toHaveCount(0);
  await expect(gallery.locator(".photo-room-label")).toHaveCount(0);
  await expect(gallery.getByText("Brochure cover", { exact: true })).toBeVisible();
  await expect(gallery.getByRole("button", { name: "More actions for photo 1" })).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await page.getByRole("heading", { name: "Property facts" }).evaluate((heading) => {
      heading.scrollIntoView({ block: "start" });
    });
    await page.screenshot({
      path: testInfo.outputPath(`single-photo-${String(width)}.png`),
      fullPage: true,
    });
  }
  await gallery.getByRole("button", { name: "More actions for photo 1" }).click();
  const options = page.getByRole("dialog", { name: "Photo options" });
  const brochureSelection = options.getByRole("checkbox", {
    name: "Include in brochure",
  });
  await expect(brochureSelection).toBeChecked();
  await brochureSelection.uncheck();
  expect(writes).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(gallery.getByRole("button", { name: "Save photo settings" })).toBeVisible();
});

test("archiving while reordering returns to a valid quiet photo view", async ({
  page,
}) => {
  const { gallery } = await installGallery(page, {
    photoLabels: ["Front exterior", "Garden"],
  });
  await gallery.getByRole("button", { name: "Reorder", exact: true }).click();
  await expect(
    gallery.getByRole("button", { name: "Drag Front exterior to reorder" }),
  ).toBeVisible();
  await gallery
    .getByRole("button", { name: "More actions for Garden" })
    .click();
  await page
    .getByRole("dialog", { name: "Photo options" })
    .getByRole("button", { name: "Archive photo" })
    .click();
  await expect(gallery.getByRole("button", { name: "Done reordering" })).toHaveCount(0);
  await expect(gallery.getByRole("button", { name: /Drag .* to reorder/u })).toHaveCount(0);
  await expect(gallery.getByRole("button", { name: "Reorder", exact: true })).toHaveCount(0);
  const filters = gallery.getByRole("group", { name: "Photo filters" });
  await expect(filters.getByRole("button", { name: "All 1", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    filters.getByRole("button", { name: "Archived 1", exact: true }),
  ).toBeVisible();
});
