import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve, sep } from "node:path";
import { chromium, expect as browserExpect, type Browser, type BrowserContext, type Page, type Response as PlaywrightResponse } from "@playwright/test";
import { afterAll, beforeAll, expect, test } from "vitest";
import { app } from "../apps/gateway/src/index.js";
import type { Env } from "../apps/gateway/src/types.js";
import { environment } from "./helpers.js";

interface LocalCrm {
  readonly worker: {
    dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
    dispose(): Promise<void>;
  };
  readonly db: D1Database;
}

interface LocalCrmHelpers {
  createLocalCrm(options?: Record<string, unknown>): Promise<LocalCrm>;
  seedAgency(
    db: D1Database,
    agencyId: string,
    members: readonly { readonly userId: string; readonly role: string }[],
    enabled?: boolean,
  ): Promise<void>;
  callCrm(
    worker: LocalCrm["worker"],
    agencyId: string,
    userId: string,
    name: string,
    input: unknown,
    idempotencyKey?: string,
    human?: boolean,
  ): Promise<Response>;
  draftPerson(displayName: string, email?: string): Record<string, unknown>;
}

const crmRoot = resolve(process.env["CRM_REPO_ROOT"] ?? "../crm");
const frontendRoot = resolve("dist/frontend");
const primaryAgency = "org-a";
const secondaryAgency = "org-b";
const primaryUser = "alice";
const secondaryUser = "bob";

let browser: Browser | undefined;
let crm: LocalCrm | undefined;
let server: ReturnType<typeof createServer> | undefined;
let origin = "";
let propertyId = "";
let saleInstructionId = "";
let lettingInstructionId = "";
let landlordId = "";
let tenantId = "";
const blockedBrowserRequests: string[] = [];

function propertyData() {
  return {
    internalReference: "QUAL-CRM-1",
    subtype: "Detached House",
    category: "residential",
    address: {
      lines: ["17 Qualification Avenue"],
      localityOrTownland: null,
      townOrCity: "Naas",
      countyOrRegion: "Kildare",
      postalCode: "W91 TEST",
      countryCode: "IE",
    },
    latitude: null,
    longitude: null,
    locationDescription: null,
    parentPropertyId: null,
    unitOrLotReference: null,
    folioReferences: [],
    titleDocumentIds: [],
    tenure: "unknown",
    occupancy: null,
    availableFrom: null,
    buildingArea: null,
    landArea: null,
    description: "Synthetic local qualification property.",
    features: ["garden"],
    services: [],
    condition: null,
    construction: null,
    assetDocumentIds: [],
    materialClaims: {},
    details: {
      dwellingSubtype: "Detached House",
      bedrooms: 3,
      bathrooms: 2,
      receptionRooms: 1,
      storeys: 2,
      furnishing: null,
      heating: [],
      parking: "driveway",
      outdoorSpace: "garden",
      accessibilityFeatures: [],
      managementCompany: null,
      serviceChargeCents: null,
    },
  };
}

function instructionData(
  instructionPropertyId: string,
  clientPartyId: string,
  serviceType: "sale" | "letting",
) {
  const letting = serviceType === "letting";
  const amountCents = letting ? 220_000 : 47_500_000;
  return {
    propertyId: instructionPropertyId,
    serviceType,
    saleMethod: letting ? "not_applicable" : "private_treaty",
    clientPartyIds: [clientPartyId],
    authorisedRepresentativePartyIds: [],
    assignedAgentId: primaryUser,
    branchLabel: "Naas",
    startDate: "2026-11-01",
    endDate: null,
    agencyArrangement: "sole",
    serviceAgreementVersion: "qualification-v1",
    serviceAgreementDocumentIds: [letting ? "synthetic-letting-agreement" : "synthetic-sale-agreement"],
    agreementSignedDates: ["2026-11-01"],
    agreementDueDate: "2026-11-01",
    advisedValueCents: amountCents,
    valuationDate: "2026-11-01",
    valuationAuthorId: primaryUser,
    valuationEvidenceDocumentIds: [],
    priceHistory: [{
      amountCents,
      effectiveAt: "2026-11-01T10:00:00.000Z",
      qualifier: letting ? null : "Guide price",
      changedBy: primaryUser,
      provenance: null,
    }],
    rentFrequency: letting ? "month" : null,
    amountIncludesTaxesAndCharges: null,
    agreedFeeCents: null,
    feeBasis: letting ? "One month of achieved rent" : "One per cent of achieved price",
    vatTreatment: "VAT applies",
    outlayCents: 0,
    marketingApprovedAt: null,
    marketingApprovedBy: null,
    publicationReferences: [],
    externalOutcome: null,
    status: "draft",
    statusHistory: [{
      status: "draft",
      at: "2026-11-01T10:00:00.000Z",
      by: primaryUser,
      reason: null,
    }],
  };
}

function contentType(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

async function asset(request: Request): Promise<Response> {
  const pathname = decodeURIComponent(new URL(request.url).pathname);
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const path = resolve(frontendRoot, relative);
  if (path !== frontendRoot && !path.startsWith(frontendRoot + sep)) return new Response("Not found", { status: 404 });
  try {
    const bytes = await readFile(path);
    return new Response(bytes, { headers: { "content-type": contentType(path) } });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

async function requestBody(request: IncomingMessage): Promise<Uint8Array | undefined> {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

async function serveApp(request: IncomingMessage, response: ServerResponse, env: Env): Promise<void> {
  const url = new URL(request.url ?? "/", origin);
  const body = await requestBody(request);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
    else if (value !== undefined) headers.set(name, value);
  }
  const result = await app.fetch(new Request(url, {
    method: request.method,
    headers,
    body,
    redirect: "manual",
  }), env);
  response.statusCode = result.status;
  result.headers.forEach((value, name) => response.setHeader(name, value));
  if (!result.body) {
    response.end();
    return;
  }
  const reader = result.body.getReader();
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    response.write(next.value);
  }
  response.end();
}

function withFullCrmRelease(base: Env["DB"]): Env["DB"] {
  // The unit-test D1 schema deliberately omits the production CRM release
  // directory. Supply only that read decision; every CRM DTO and mutation
  // below still crosses the real DSH service binding into the real CRM worker.
  const scoped = {
    prepare(query: string) {
      if (query.includes("SELECT a.release_scope FROM crm_agencies")) {
        return {
          bind: () => ({ first: async () => ({ release_scope: "full" }) }),
        };
      }
      return base.prepare(query);
    },
    batch: base.batch.bind(base),
    withSession() {
      return scoped;
    },
  };
  return scoped as unknown as Env["DB"];
}

async function authenticatedContext(userId: string): Promise<BrowserContext> {
  const context = await browser!.newContext({ baseURL: origin });
  await context.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin !== origin) {
      blockedBrowserRequests.push(route.request().url());
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
  await context.addCookies([{ name: "office_session", value: userId, url: origin }]);
  return context;
}

beforeAll(async () => {
  await access(resolve(frontendRoot, "index.html"));
  const crmModulePath = resolve(crmRoot, "scripts/local-worker.mjs");
  try {
    await access(crmModulePath);
  } catch {
    throw new Error(
      `The CRM qualification helper was not found at ${crmModulePath}. Set CRM_REPO_ROOT to the CRM repository root.`,
    );
  }
  const helpers = await import(crmModulePath) as LocalCrmHelpers;
  crm = await helpers.createLocalCrm({
    sourceRoot: crmRoot,
    outboundService: async () => {
      throw new Error("Outbound services are disabled during local CRM qualification.");
    },
  });
  await helpers.seedAgency(crm.db, primaryAgency, [{ userId: primaryUser, role: "owner" }]);
  await helpers.seedAgency(crm.db, secondaryAgency, [{ userId: secondaryUser, role: "owner" }]);
  const operation = async <T>(name: string, input: unknown, key: string): Promise<T> => {
    const response = await helpers.callCrm(
      crm!.worker,
      primaryAgency,
      primaryUser,
      name,
      input,
      key,
      true,
    );
    const text = await response.text();
    expect(response.status, `${name}: ${text}`).toBe(200);
    return (JSON.parse(text) as { result: T }).result;
  };
  const created = await helpers.callCrm(
    crm.worker,
    primaryAgency,
    primaryUser,
    "record.create",
    { kind: "property", data: propertyData() },
    "browser-qualification-property",
    true,
  );
  expect(created.status, await created.clone().text()).toBe(200);
  propertyId = String((await created.json() as { result: { id: string } }).result.id);
  const seller = await operation<{ id: string }>("record.create", {
    kind: "person",
    data: helpers.draftPerson("Synthetic Seller", "seller@example.test"),
  }, "browser-qualification-seller");
  const buyer = await operation<{ id: string }>("record.create", {
    kind: "person",
    data: helpers.draftPerson("Synthetic Buyer", "buyer@example.test"),
  }, "browser-qualification-buyer");
  const landlord = await operation<{ id: string }>("record.create", {
    kind: "person",
    data: helpers.draftPerson("Synthetic Landlord", "landlord@example.test"),
  }, "browser-qualification-landlord");
  const tenant = await operation<{ id: string }>("record.create", {
    kind: "person",
    data: helpers.draftPerson("Synthetic Tenant", "tenant@example.test"),
  }, "browser-qualification-tenant");
  landlordId = landlord.id;
  tenantId = tenant.id;
  const saleInstruction = await operation<{ id: string }>("record.create", {
    kind: "instruction",
    data: instructionData(propertyId, seller.id, "sale"),
  }, "browser-qualification-sale-instruction");
  const lettingInstruction = await operation<{ id: string }>("record.create", {
    kind: "instruction",
    data: instructionData(propertyId, landlord.id, "letting"),
  }, "browser-qualification-letting-instruction");
  const activateInstruction = async (id: string, prefix: string) => {
    let record = await operation<{ id: string; revision: number }>(
      "instruction.marketing.approve",
      { id, expectedRevision: 1 },
      `${prefix}-approve`,
    );
    for (const status of ["instructed", "preparing", "marketing"]) {
      record = await operation<{ id: string; revision: number }>(
        "instruction.transition",
        { id, expectedRevision: record.revision, status, reason: "Synthetic browser qualification." },
        `${prefix}-${status}`,
      );
    }
    return record;
  };
  await activateInstruction(saleInstruction.id, "browser-qualification-sale");
  await activateInstruction(lettingInstruction.id, "browser-qualification-letting");
  saleInstructionId = saleInstruction.id;
  lettingInstructionId = lettingInstruction.id;
  await operation("record.create", {
    kind: "relationship",
    data: {
      fromPartyId: tenant.id,
      targetKind: "property",
      targetId: propertyId,
      role: "applicant",
      effectiveFrom: "2026-11-01",
      effectiveTo: null,
      capacity: null,
      authorityEvidenceDocumentIds: [],
      ownershipShareBasisPoints: null,
    },
  }, "browser-qualification-tenant-relationship");
  await operation("task.create", {
    data: {
      title: "Prepare viewing pack",
      description: null,
      assignedTo: primaryUser,
      dueAt: null,
      status: "open",
      linkedRecordKind: "instruction",
      linkedRecordId: saleInstruction.id,
    },
  }, "browser-qualification-task");
  await operation("enquiry.create", {
    data: {
      sourceChannel: "telephone",
      sourceMessageId: null,
      receivedAt: "2026-11-12T09:00:00.000Z",
      contactPartyId: buyer.id,
      unresolvedIdentity: null,
      propertyId,
      instructionId: saleInstruction.id,
      originalMessageDocumentId: null,
      extractedRequest: "Arrange a viewing.",
      assignedAgentId: primaryUser,
      nextAction: null,
      status: "new",
      provenance: {
        source: "manual",
        sourceReference: null,
        verificationStatus: "confirmed",
        verifiedBy: primaryUser,
        verifiedAt: "2026-11-12T09:00:00.000Z",
      },
    },
  }, "browser-qualification-enquiry");
  await operation("viewing.create", {
    data: {
      propertyId,
      instructionId: saleInstruction.id,
      assignedAgentId: primaryUser,
      startAt: "2026-11-13T10:00:00.000Z",
      endAt: "2026-11-13T10:30:00.000Z",
      timezone: "Europe/Dublin",
      location: "17 Qualification Avenue",
      groupOrOpenViewing: false,
      attendees: [{ partyId: buyer.id, attendance: "unknown", feedback: null, feedbackRecordedAt: null }],
      followUp: null,
      status: "proposed",
    },
  }, "browser-qualification-viewing");

  const fixture = await environment();
  const env = fixture.env;
  env.ENVIRONMENT = "local";
  env.DB = withFullCrmRelease(env.DB);
  env.CRM = {
    fetch: async (request: Request) => {
      const body = ["GET", "HEAD"].includes(request.method)
        ? undefined
        : new Uint8Array(await request.arrayBuffer());
      return crm!.worker.dispatchFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body,
        redirect: "manual",
      });
    },
  } as Fetcher;
  env.ASSETS = { fetch: asset } as Fetcher;

  server = createServer((request, response) => {
    serveApp(request, response, env).catch((error: unknown) => {
      response.statusCode = 500;
      response.end(error instanceof Error ? error.message : "Qualification server failed.");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${String(address.port)}`;
  env.APP_ORIGIN = origin;
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  const cleanup: Promise<unknown>[] = [];
  if (browser) cleanup.push(browser.close());
  if (server) {
    cleanup.push(new Promise<void>((resolveClose, rejectClose) => {
      server!.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
    }));
  }
  if (crm) cleanup.push(crm.worker.dispose());
  const results = await Promise.allSettled(cleanup);
  expect(blockedBrowserRequests).toEqual([]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") {
    throw failed.reason instanceof Error
      ? failed.reason
      : new Error(`Qualification cleanup failed: ${String(failed.reason)}`);
  }
});

test("renders the actual CRM property list and detail through the actual DSH gateway", async () => {
  const context = await authenticatedContext(primaryUser);
  try {
    const page = await context.newPage();
    await page.goto("/account#properties");
    await browserExpect(page.getByRole("heading", { name: "Property directory" })).toBeVisible();
    await browserExpect(page.getByText("17 Qualification Avenue", { exact: true })).toBeVisible();
    await page.getByRole("link").filter({ hasText: "17 Qualification Avenue" }).click();
    await browserExpect(page).toHaveURL(new RegExp(`#/properties/${primaryAgency}/${propertyId}/overview$`));
    await browserExpect(page.getByRole("heading", { name: "17 Qualification Avenue" })).toBeVisible();
    await page.getByLabel("Instruction").selectOption(saleInstructionId);
    await browserExpect(page).toHaveURL(new RegExp(`/instructions/${saleInstructionId}/overview$`));
    await browserExpect(page.getByRole("heading", { name: "Current instruction" })).toBeVisible();
    await browserExpect(page.getByText(/€475,000/u).first()).toBeVisible();
    await browserExpect(page.getByText("Synthetic Seller", { exact: false })).toHaveCount(0);
    await browserExpect(page.getByText("Synthetic local qualification property.")).toBeVisible();
  } finally {
    await context.close();
  }
});

async function waitForOperation(page: Page, operation: string, action: () => Promise<void>): Promise<PlaywrightResponse> {
  const response = page.waitForResponse((candidate) =>
    new URL(candidate.url()).pathname === `/api/crm/operations/${operation}`,
  );
  await action();
  return response;
}

test("runs actual task, enquiry, viewing and offer workflows from the owned UI", async () => {
  const context = await authenticatedContext(primaryUser);
  try {
    const page = await context.newPage();
    await page.goto(`/account#/properties/${primaryAgency}/${propertyId}/instructions/${saleInstructionId}/work`);
    await browserExpect(page.getByRole("heading", { name: "Current instruction" })).toBeVisible();
    await browserExpect(page.getByText(/€475,000/u).first()).toBeVisible();

    const taskTransition = await waitForOperation(page, "task.transition", async () => {
      await page.getByLabel("Status for Prepare viewing pack").selectOption("completed");
    });
    expect(taskTransition.status()).toBe(200);
    await browserExpect(page.getByLabel("Status for Prepare viewing pack")).toHaveCount(0);
    await browserExpect(page.getByText("Completed", { exact: true })).toBeVisible();

    const enquiryTransition = await waitForOperation(page, "enquiry.transition", async () => {
      await page.getByLabel("Status for Enquiry").selectOption("assigned");
    });
    expect(enquiryTransition.status()).toBe(200);
    await browserExpect(page.getByLabel("Status for Enquiry")).toHaveValue("assigned");

    const viewingStatus = page.getByLabel("Status for Viewing");
    await browserExpect(viewingStatus).toHaveValue("proposed");
    await browserExpect(viewingStatus.locator('option[value="scheduled"]')).toHaveCount(0);
    await browserExpect(page.getByText("Calendar booking changes are unavailable here.")).toBeVisible();
    const viewingTransition = await waitForOperation(page, "viewing.transition", async () => {
      await viewingStatus.selectOption("cancelled");
    });
    expect(viewingTransition.status(), await viewingTransition.text()).toBe(200);
    await browserExpect(page.getByLabel("Status for Viewing")).toHaveCount(0);
    await browserExpect(page.getByText("Cancelled", { exact: true })).toBeVisible();

    await page.locator("summary").filter({ hasText: "Record offer" }).click();
    await page.getByLabel("Offering party").fill("Synthetic Buyer");
    await page.getByRole("button", { name: "Search People" }).click();
    await page.getByRole("button", { name: "Synthetic Buyer" }).click();
    await page.getByLabel("Amount (€)").fill("475000");
    await page.getByLabel("Received at").fill("2026-11-12T12:00");
    await page.getByLabel("Channel").fill("telephone");
    await page.getByLabel(/I confirm this offer/u).check();
    const offerCreated = await waitForOperation(page, "offer.create", async () => {
      await page.getByRole("button", { name: "Record offer" }).click();
    });
    expect(offerCreated.status()).toBe(200);

    const offers = page.getByRole("heading", { name: "Offers" }).locator("..");
    await browserExpect(offers.getByText("Offer", { exact: true })).toBeVisible();
    await offers.getByText("Manage offer", { exact: true }).click();
    await offers.getByLabel("Revised amount (€)").fill("480000");
    await offers.getByLabel("Reason", { exact: true }).fill("Revised synthetic terms");
    await offers.getByLabel(/I confirm these revised terms/u).check();
    const offerAmended = await waitForOperation(page, "offer.amend", async () => {
      await offers.getByRole("button", { name: "Record amendment" }).click();
    });
    expect(offerAmended.status()).toBe(200);
    await browserExpect(offers.getByLabel("Revised amount (€)")).toHaveValue("480000");
  } finally {
    await context.close();
  }
});

test("starts a letting from real instruction parties and denies the other agency", async () => {
  const context = await authenticatedContext(primaryUser);
  try {
    const page = await context.newPage();
    await page.goto(`/account#/properties/${primaryAgency}/${propertyId}/instructions/${lettingInstructionId}/work`);
    await browserExpect(page.getByText(/€2,200 per month/u).first()).toBeVisible();
    await page.locator("summary").filter({ hasText: "Start letting transaction" }).click();
    await page.getByLabel("Landlord People IDs").fill(landlordId);
    await page.getByLabel("Tenant People IDs").fill(tenantId);
    await page.getByLabel("Agreed rent (€)").fill("2200");
    await page.getByLabel("Rent frequency").selectOption("month");
    await page.getByLabel(/I confirm the parties and agreed terms/u).check();
    const lettingStarted = await waitForOperation(page, "letting.start", async () => {
      await page.getByRole("button", { name: "Start letting transaction" }).click();
    });
    expect(lettingStarted.status()).toBe(200);
    const transactions = page.getByRole("heading", { name: "Transaction" }).locator("..");
    await browserExpect(transactions.getByText("Letting transaction", { exact: true })).toBeVisible();
    await browserExpect(transactions.getByText("Application", { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }

  const otherContext = await authenticatedContext(secondaryUser);
  try {
    const page = await otherContext.newPage();
    await page.goto("/account#properties");
    await browserExpect(page.getByRole("heading", { name: "Property directory" })).toBeVisible();
    await browserExpect(page.getByText("No properties are available yet.")).toBeVisible();
    await browserExpect(page.getByText("17 Qualification Avenue", { exact: false })).toHaveCount(0);
    const headers = {
      origin,
      "content-type": "application/json",
      "x-office-organisation": secondaryAgency,
    };
    const detail = await page.request.post(`${origin}/api/crm/operations/property.catalogue.get`, {
      headers,
      data: { input: { id: propertyId, includeEditor: true } },
    });
    expect(detail.status()).toBe(404);
    const work = await page.request.post(`${origin}/api/crm/operations/property.work.get`, {
      headers,
      data: { input: { propertyId, instructionId: saleInstructionId } },
    });
    expect(work.status()).toBe(404);
  } finally {
    await otherContext.close();
  }
});
