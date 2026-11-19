import { expect, test, type Locator, type Page } from "@playwright/test";

interface Call {
  readonly operation: string;
  readonly input: Record<string, unknown>;
  readonly key?: string;
}

const calls = async (page: Page): Promise<Call[]> => JSON.parse(
  await page.evaluate(() => document.documentElement.dataset.dealCalls ?? "[]"),
) as Call[];

async function openSale(page: Page): Promise<Locator> {
  await page.goto("/deal-actions-proof");
  await page.getByText("Manage offer", { exact: true }).click();
  return page.getByRole("button", { name: "Start sale transaction" });
}

test("sale start serialises rapid submits and reuses the exact uncertain request", async ({ page }) => {
  const submit = await openSale(page);
  await page.getByLabel("Expected deposit (€)").fill("45000");
  await page.getByLabel(/I confirm this accepted offer/u).check();
  await submit.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });

  await expect.poll(async () => (await calls(page)).length).toBe(1);
  await expect(submit).toBeDisabled();
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleFailure(): void } }).dealActionsProof.settleFailure());
  await expect(page.getByText("Connection outcome unknown.", { exact: true })).toBeVisible();
  await expect(submit).toBeEnabled();

  await submit.click();
  await expect.poll(async () => (await calls(page)).length).toBe(2);
  const attempted = await calls(page);
  expect(attempted[1]).toEqual(attempted[0]);
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSuccess(): void } }).dealActionsProof.settleSuccess());
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.dealSaved)).toBe("1");
});

test("changing sale terms after a failure creates a fresh request identity", async ({ page }) => {
  const submit = await openSale(page);
  const deposit = page.getByLabel("Expected deposit (€)");
  await deposit.fill("45000");
  await page.getByLabel(/I confirm this accepted offer/u).check();
  await submit.click();
  await expect.poll(async () => (await calls(page)).length).toBe(1);
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleFailure(): void } }).dealActionsProof.settleFailure());
  await expect(submit).toBeEnabled();

  await deposit.fill("50000");
  await submit.click();
  await expect.poll(async () => (await calls(page)).length).toBe(2);
  const attempted = await calls(page);
  expect(attempted[1]?.key).not.toBe(attempted[0]?.key);
  expect(attempted[1]?.input).not.toEqual(attempted[0]?.input);
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSuccess(): void } }).dealActionsProof.settleSuccess());
});

test("deal actions show CRM names while submitting the selected People and document IDs", async ({ page }) => {
  const submit = await openSale(page);
  await expect(page.getByText("Ada Seller", { exact: true })).toBeVisible();
  await expect(page.getByText("seller-1", { exact: true })).toHaveCount(0);
  await expect(page.getByText("document-1", { exact: true })).toHaveCount(0);

  const seller = page.getByRole("group", { name: "Seller solicitor" });
  await seller.getByLabel("Find seller solicitor").fill("seller firm");
  await seller.getByRole("button", { name: "Search People" }).click();
  await seller.getByRole("button", { name: "Seller Legal" }).click();
  const buyer = page.getByRole("group", { name: "Buyer solicitor" });
  await buyer.getByLabel("Find buyer solicitor").fill("buyer firm");
  await buyer.getByRole("button", { name: "Search People" }).click();
  await buyer.getByRole("button", { name: "Buyer Legal" }).click();
  await page.getByLabel(/I confirm this accepted offer/u).check();
  await submit.click();

  await expect.poll(async () => (await calls(page)).length).toBe(1);
  const attempted = await calls(page);
  expect(attempted[0]?.input).toMatchObject({
    sellerSolicitorPartyIds: ["seller-solicitor-1"],
    buyerSolicitorPartyIds: ["buyer-solicitor-1"],
  });
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSuccess(): void } }).dealActionsProof.settleSuccess());
});

test("changing a solicitor query can search again while the earlier request is pending", async ({ page }) => {
  await openSale(page);
  const seller = page.getByRole("group", { name: "Seller solicitor" });
  await seller.getByLabel("Find seller solicitor").fill("slow firm");
  await seller.getByRole("button", { name: "Search People" }).click();
  await expect(seller.getByRole("button", { name: "Searching…" })).toBeDisabled();

  await seller.getByLabel("Find seller solicitor").fill("seller firm");
  await expect(seller.getByRole("button", { name: "Search People" })).toBeEnabled();
  await seller.getByRole("button", { name: "Search People" }).click();
  await expect(seller.getByRole("button", { name: /Seller Legal/u })).toContainText("seller@example.test");

  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSlowSearch(): void } }).dealActionsProof.settleSlowSearch());
  await expect(seller.getByText("Stale Legal", { exact: true })).toHaveCount(0);
});
