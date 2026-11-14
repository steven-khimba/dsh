import { expect, type Route } from "@playwright/test";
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

const property = {
  id: "property-create",
  revision: 1,
  title: "Create proof property",
  address: "Create proof property, Dublin",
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
    internalReference: "CREATE-1",
    address: {
      lines: ["Create proof property"],
      localityOrTownland: null,
      townOrCity: "Dublin",
      countyOrRegion: "Dublin",
      postalCode: null,
      countryCode: "IE",
    },
    description: "Create retry proof",
    saleMethod: "private_treaty",
    priceOverridden: false,
    saleMethodOverridden: false,
    instruction: null,
  },
};

async function fulfilOperation(route: Route, result: unknown): Promise<void> {
  await route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { result },
  });
}

test("property creates block re-entry and retain the exact retry envelope", async ({
  page,
}) => {
  const requests: {
    readonly input: Record<string, unknown>;
    readonly idempotencyKey: string;
  }[] = [];
  let releaseFirst: (() => void) | undefined;
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstStarted: (() => void) | undefined;
  const firstRequest = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });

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
        property,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "property.work.list") {
      await fulfilOperation(route, { items: [], next: null });
      return;
    }
    if (operation === "task.create") {
      requests.push({
        input: body.input ?? {},
        idempotencyKey: body.idempotencyKey ?? "",
      });
      if (requests.length === 1) {
        firstStarted?.();
        await firstResponse;
        await route.fulfill({
          status: 500,
          headers: { "x-office-organisation": "proof-org" },
          json: { error: "The create outcome is unknown." },
        });
        return;
      }
      await fulfilOperation(route, { id: `task-${String(requests.length)}` });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-create/work",
  );
  const composer = page
    .locator("details.property-composer")
    .filter({ hasText: "Create task" });
  await composer.locator("summary").click();
  await composer.getByLabel("Title").fill("Confirm valuation");
  const form = composer.locator("form");

  await form.evaluate((element) => {
    if (!(element instanceof HTMLFormElement)) throw new Error("Form missing");
    element.requestSubmit();
    element.requestSubmit();
  });
  await firstRequest;
  expect(requests).toHaveLength(1);
  await expect(form.locator('button[type="submit"]')).toBeDisabled();

  releaseFirst?.();
  await expect(composer.getByText("The create outcome is unknown.")).toBeVisible();
  await expect(form.locator('button[type="submit"]')).toBeEnabled();
  await form.locator('button[type="submit"]').click();
  await expect(composer.getByText("Task created.")).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);

  await composer.getByLabel("Title").fill("Confirm valuation");
  await form.locator('button[type="submit"]').click();
  await expect.poll(() => requests.length).toBe(3);
  expect(requests[2]?.idempotencyKey).not.toBe(requests[1]?.idempotencyKey);
  expect(requests[2]?.input).toEqual(requests[1]?.input);
});

test("instruction retries retain their generated timestamp and idempotency key", async ({
  page,
}) => {
  const requests: {
    readonly input: Record<string, unknown>;
    readonly idempotencyKey: string;
  }[] = [];
  let releaseFirst: (() => void) | undefined;
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstStarted: (() => void) | undefined;
  const firstRequest = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });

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
        property,
        instructions: [],
        selectedInstruction: null,
        counts: {},
      });
      return;
    }
    if (operation === "relationship.listFor") {
      await fulfilOperation(route, {
        records: [
          {
            relationship: {
              id: "relationship-owner",
              kind: "relationship",
              revision: 1,
              updatedAt: "2026-11-12T12:00:00.000Z",
              data: {
                role: "owner",
                effectiveFrom: null,
                effectiveTo: null,
              },
            },
            party: {
              id: "person-owner",
              name: "Alice Owner",
              archivedAt: null,
            },
            target: null,
          },
        ],
        nextCursor: null,
      });
      return;
    }
    if (operation === "record.create") {
      requests.push({
        input: body.input ?? {},
        idempotencyKey: body.idempotencyKey ?? "",
      });
      if (requests.length === 1) {
        firstStarted?.();
        await firstResponse;
      }
      await route.fulfill({
        status: 500,
        headers: { "x-office-organisation": "proof-org" },
        json: { error: "The instruction outcome is unknown." },
      });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-create/overview",
  );
  const propertyContext = page.locator("details.property-context");
  await expect(propertyContext).not.toHaveAttribute("open");
  await propertyContext.locator("summary").click();
  await page.getByRole("button", { name: "Create instruction" }).click();
  const form = page.locator(".instruction-composer form");
  await form.getByLabel("Service").selectOption("sale");
  await form.getByLabel(/Alice Owner/u).check();
  await form.getByLabel("Branch").fill("Naas");

  await form.evaluate((element) => {
    if (!(element instanceof HTMLFormElement)) throw new Error("Form missing");
    element.requestSubmit();
    element.requestSubmit();
  });
  await firstRequest;
  expect(requests).toHaveLength(1);
  await expect(form.getByLabel("Service")).toBeDisabled();
  await expect(form.getByLabel(/Alice Owner/u)).toBeDisabled();
  await expect(form.locator('button[type="submit"]')).toBeDisabled();

  releaseFirst?.();
  await expect(
    page.getByText("The instruction outcome is unknown."),
  ).toBeVisible();
  await form.locator('button[type="submit"]').click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toEqual(requests[0]);
  const instructionInput = requests[0]?.input["data"] as
    | Record<string, unknown>
    | undefined;
  const statusHistory = instructionInput?.["statusHistory"] as
    | readonly Record<string, unknown>[]
    | undefined;
  expect(statusHistory?.[0]?.["at"]).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
});
