import { expect, type Route } from "@playwright/test";
import { test } from "./embedded-office.js";
import { fulfilOperation, profile } from "./properties-test-support.js";

const prospectView = (address: string) => ({
  prospect: {
    id: "prospect-recovery", revision: 1, updatedAt: "2026-11-29T12:00:00.000Z",
    data: {
      status: "new", propertyId: null, contactPartyId: null,
      submittedProperty: { address, eircode: null, propertyType: null },
      submittedContact: null, unresolvedIdentity: null,
    },
  },
  contact: null, property: null, instruction: null, nextFollowUp: null,
});

test("prospect create recovery reuses an exact remount and blocks changed input", async ({ page }) => {
  const token = "aab9af0d-a615-4cf8-a19c-a6014ce6cc42";
  const requests: { readonly key: string; readonly input: Record<string, unknown> }[] = [];
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/staff", (route) => route.fulfill({
    headers: { "x-office-organisation": "proof-org" }, json: { staff: [] },
  }));
  await page.route(`**/api/workspace/valuation-enquiry-prefill/${token}`, (route) => route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { address: null, eircode: null, propertyType: null, purpose: null, propertyId: null },
  }));
  await page.route("**/api/crm/operations/*", async (route: Route) => {
    const operation = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
    if (operation === "prospect.save") {
      const body = route.request().postDataJSON() as { readonly idempotencyKey: string; readonly input: Record<string, unknown> };
      requests.push({ key: body.idempotencyKey, input: body.input });
      if (requests.length < 3) {
        await route.fulfill({
          status: 503, headers: { "x-office-organisation": "proof-org" },
          json: { error: "The create outcome is unknown." },
        });
      } else await fulfilOperation(route, prospectView("2 Changed Road"));
      return;
    }
    if (operation === "prospect.get") await fulfilOperation(route, prospectView("2 Changed Road"));
    else if (operation === "valuation.case.list") await fulfilOperation(route, { cases: [], next: null });
    else await fulfilOperation(route, { properties: [], next: null });
  });

  await page.goto(`/account-proof#properties/prospects/new/${token}`);
  await page.getByLabel("Submitted address").fill("1 Original Road");
  await page.getByLabel("Submitted name").fill("Private Person");
  await page.getByRole("button", { name: "Save valuation enquiry" }).click();
  await expect(page.getByRole("alert")).toHaveText("The create outcome is unknown.");
  expect(requests).toHaveLength(1);
  const storage = await page.evaluate(() => Object.values(sessionStorage).join("\n"));
  expect(storage).not.toContain("1 Original Road");
  expect(storage).not.toContain("Private Person");

  await page.reload();
  await expect(page.getByText("An earlier create request may already have succeeded.", { exact: false })).toBeVisible();
  await page.getByLabel("Submitted address").fill("1 Original Road");
  await page.getByLabel("Submitted name").fill("Private Person");
  await page.getByRole("button", { name: "Save valuation enquiry" }).click();
  await expect(page.getByRole("alert")).toHaveText("The create outcome is unknown.");
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);

  await page.reload();
  await page.getByLabel("Submitted address").fill("2 Changed Road");
  await page.getByLabel("Submitted name").fill("Private Person");
  await page.getByRole("button", { name: "Save valuation enquiry" }).click();
  await expect(page.getByRole("alert")).toContainText("Restore its exact details or check the register");
  expect(requests).toHaveLength(2);

  await page.getByRole("button", { name: "I checked CRM — clear saved retry" }).click();
  await page.getByRole("button", { name: "Save valuation enquiry" }).click();
  await expect(page.getByRole("heading", { name: "2 Changed Road" })).toBeVisible();
  expect(requests).toHaveLength(3);
  expect(requests[2]?.key).not.toBe(requests[1]?.key);
});
