import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve, sep } from "node:path";
import { chromium, expect as browserExpect, type Browser, type BrowserContext, type Frame } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, expect, test } from "vitest";
import { privateWorkspace } from "../apps/gateway/src/db.js";
import { app } from "../apps/gateway/src/index.js";
import { hash, now } from "../apps/gateway/src/security.js";
import type { Env } from "../apps/gateway/src/types.js";
import { environment } from "./helpers.js";
import { qualifyResidentialTenancy } from "./residential-browser-qualification.js";
import { qualifyLedgerMonthEnd } from "./ledger-browser-qualification.js";
import { qualifyGeneratedMandate, waitForOperation } from "./mandate-browser-qualification.js";
import { qualifyLegacyMandate } from "./legacy-mandate-browser-qualification.js";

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
const openingReviewer = "carol";

let browser: Browser | undefined;
let crm: LocalCrm | undefined;
let crmHelpers: LocalCrmHelpers | undefined;
let server: ReturnType<typeof createServer> | undefined;
let origin = "";
let propertyId = "";
let saleInstructionId = "";
let lettingInstructionId = "";
let landlordId = "";
let tenantId = "";
const blockedBrowserRequests: string[] = [];
const workspaceByAgency = new Map<string, string>();
let openingReviewerWorkspace = "";
const parentFixture = "/__qualification/office-parent";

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

function withCrmReleaseDirectory(base: Env["DB"], directory: D1Database): Env["DB"] {
  // Production shares the release directory between the gateway and CRM. The
  // local harness has two database bindings, so send these directory reads to
  // the existing CRM fixture database with its actual seeded memberships.
  const scoped = {
    prepare(query: string) {
      if (query.includes("SELECT a.release_scope FROM crm_agencies")
        || query === "SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1") {
        return directory.prepare(query);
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
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      blockedBrowserRequests.push(url.origin + url.pathname);
      await route.abort("blockedbyclient");
      return;
    }
    if (url.pathname === parentFixture) {
      await route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Office qualification fixture</title><body></body>" });
      return;
    }
    await route.continue();
  });
  await context.addCookies([{ name: "office_session", value: userId, url: origin }]);
  const profile = await context.request.get(`${origin}/api/me`);
  expect(profile.status()).toBe(200);
  expect(await profile.json(), "Authenticated CRM qualification scope").toMatchObject({ crmScope: "full" });
  return context;
}

async function openOfficePanel(context: BrowserContext, organisation: string, hash: string, fixtureWorkspace?: string): Promise<Frame> {
  const workspace = fixtureWorkspace ?? workspaceByAgency.get(organisation);
  if (!workspace) throw new Error("Workspace fixture is missing.");
  const outer = await context.newPage();
  outer.setDefaultTimeout(10_000);
  await outer.goto(parentFixture);
  const documentResponse = outer.waitForResponse(response => new URL(response.url()).pathname === "/office-panel");
  await outer.evaluate(`(({ workspace, organisation, hash }) => {
    const frame = document.createElement("iframe");
    frame.id = "qualification-office-panel";
    frame.title = "DSH Office";
    frame.width = "1200";
    frame.height = "900";
    window.addEventListener("message", event => {
      if (event.origin !== location.origin || event.source !== frame.contentWindow || typeof event.data !== "object" || !event.data) return;
      const message = event.data;
      if (message.type === "dsh-office:panel-ready") {
        frame.contentWindow?.postMessage({ type: "dsh-office:panel-activity", active: true }, location.origin);
      }
      if ((message.type === "dsh-office:section" || message.type === "dsh-office:destination") && message.destination?.startsWith("#") && frame.contentWindow) {
        frame.contentWindow.location.hash = message.destination;
      }
    });
    frame.src = '/office-panel?workspace=' + workspace + '&organisation=' + organisation + hash;
    document.body.append(frame);
  })(${JSON.stringify({ workspace, organisation, hash })})`);
  const frame = await (await outer.waitForSelector("#qualification-office-panel")).contentFrame();
  if (!frame) throw new Error("The office panel frame did not load.");
  const response = await documentResponse;
  expect(response.status(), `Office panel HTTP status for ${organisation}`).toBe(200);
  return frame;
}

async function seedOperation<T = unknown>(name: string, input: unknown, key?: string): Promise<T> {
  if (!crm || !crmHelpers) throw new Error("CRM qualification fixtures are unavailable.");
  const response = await crmHelpers.callCrm(crm.worker, primaryAgency, primaryUser, name, input, key, true);
  const text = await response.text();
  expect(response.status, `${name}: ${text}`).toBe(200);
  return (JSON.parse(text) as { result: T }).result;
}

async function activateInstruction(id: string, prefix: string) {
  let record = await seedOperation<{ id: string; revision: number }>(
    "instruction.marketing.approve", { id, expectedRevision: 1 }, `${prefix}-approve`,
  );
  for (const status of ["instructed", "preparing", "marketing"]) {
    record = await seedOperation<{ id: string; revision: number }>(
      "instruction.transition", { id, expectedRevision: record.revision, status, reason: "Synthetic browser qualification." }, `${prefix}-${status}`,
    );
  }
  return record;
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
  crmHelpers = helpers;
  crm = await helpers.createLocalCrm({
    sourceRoot: crmRoot,
    outboundService: async () => {
      throw new Error("Outbound services are disabled during local CRM qualification.");
    },
  });
  await helpers.seedAgency(crm.db, primaryAgency, [{ userId: primaryUser, role: "owner" }, { userId: openingReviewer, role: "admin" }]);
  await helpers.seedAgency(crm.db, secondaryAgency, [{ userId: secondaryUser, role: "owner" }]);
  const operation = seedOperation;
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
  fixture.db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)")
    .run(primaryAgency, now(), primaryUser);
  env.ESTATE_GUIDED_ORGANISATIONS = primaryAgency;
  fixture.db.raw.prepare("INSERT INTO users VALUES(?,?,?,?)").run(openingReviewer, "opening-reviewer@example.test", "Opening reviewer", now());
  fixture.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES(?,?,?,?)")
    .run(primaryAgency, openingReviewer, "admin", "active");
  fixture.db.raw.prepare("INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at) VALUES(?,?,?,?,?)")
    .run(await hash(openingReviewer), openingReviewer, primaryAgency, now() + 3600, now());
  env.ENVIRONMENT = "local";
  env.WORKSPACE_ROUTING = "shared";
  for (const [userId, organisationId] of [[primaryUser, primaryAgency], [secondaryUser, secondaryAgency]] as const) {
    const workspace = await privateWorkspace(env, { userId, organisationId });
    workspaceByAgency.set(organisationId, workspace.id);
  }
  openingReviewerWorkspace = (await privateWorkspace(env, { userId: openingReviewer, organisationId: primaryAgency })).id;
  env.DB = withCrmReleaseDirectory(env.DB, crm.db);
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
  const channel = process.env["PLAYWRIGHT_CHROMIUM_CHANNEL"];
  browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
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
    const page = await openOfficePanel(context, primaryAgency, "#properties");
    await browserExpect(page.getByRole("heading", { name: "Properties", exact: true })).toBeVisible();
    await browserExpect(page.getByText("17 Qualification Avenue", { exact: true })).toBeVisible();
    await page.getByRole("link").filter({ hasText: "17 Qualification Avenue" }).click();
    await browserExpect.poll(() => page.url()).toMatch(new RegExp(`#/?properties/${primaryAgency}/${propertyId}/overview$`));
    await browserExpect(page.getByRole("heading", { name: "17 Qualification Avenue" })).toBeVisible();
    await page.locator("summary").filter({ hasText: "All property work" }).click();
    await page.getByLabel("Instruction").selectOption(saleInstructionId);
    await browserExpect.poll(() => page.url()).toMatch(new RegExp(`/instructions/${saleInstructionId}/overview$`));
    await browserExpect(page.getByRole("heading", { name: "Instruction context" })).toBeVisible();
    await browserExpect(page.getByText(/€475,000/u).first()).toBeVisible();
    await browserExpect(page.getByText("Synthetic Seller", { exact: false })).toHaveCount(0);
    await page.getByText("Read listing copy", { exact: true }).click();
    await browserExpect(page.getByText("Synthetic local qualification property.", { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("records a reviewed portal email and disputes it from the actual People record", async () => {
  if (!crmHelpers) throw new Error("CRM qualification fixtures are unavailable.");
  const email = "portal-contact@example.test";
  const contact = await seedOperation<{ id: string }>("record.create", {
    kind: "person", data: crmHelpers.draftPerson("Synthetic Portal Contact", email),
  }, "browser-portal-contact");
  const context = await authenticatedContext(primaryUser);
  try {
    const page = await openOfficePanel(context, primaryAgency, `#people/${primaryAgency}/${contact.id}`);
    await page.getByText("Review email for portal access", { exact: true }).click();
    const submit = async (decision: "confirmed" | "disputed", reason: string) => {
      await page.getByRole("combobox", { name: "Email address", exact: true }).selectOption(email);
      await page.getByRole("combobox", { name: "Decision", exact: true }).selectOption(decision);
      await page.getByLabel("Reason", { exact: true }).fill(reason);
      const response = await waitForOperation(page, "people.contact.email.review", () =>
        page.getByRole("button", { name: "Record email review" }).click());
      expect(response.status(), await response.text()).toBe(200);
    };
    await submit("confirmed", "The agency confirmed the address directly with the named person.");
    await browserExpect(page.getByText("Email confirmed for portal access.")).toBeVisible();
    await submit("disputed", "The named person reported that this address is no longer theirs.");
    await browserExpect(page.getByText("Email disputed. Portal access for this address is suspended.")).toBeVisible();
  } finally {
    await context.close();
  }
});

async function syntheticAgreement(filename: string, label: string) {
  const document = await PDFDocument.create();
  document.addPage().drawText(label, { x: 48, y: 740 });
  const buffer = Buffer.from(await document.save());
  return { name: filename, mimeType: "application/pdf", buffer };
}

test("files an issued engagement letter and verifies a distinct signed copy through CRM", async () => {
  const context = await authenticatedContext(primaryUser);
  try {
    const [issuedPdf, signedPdf] = await Promise.all([
      syntheticAgreement("Issued engagement letter.pdf", "Synthetic issued seller engagement letter"),
      syntheticAgreement("Signed engagement letter.pdf", "Synthetic signed seller engagement letter"),
    ]);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const route = `#/properties/${primaryAgency}/${propertyId}/instructions/${saleInstructionId}/documents`;
    let page = await openOfficePanel(context, primaryAgency, route);
    await page.getByText("Engagement letters", { exact: true }).click();
    await browserExpect(page.getByText("No engagement letters recorded for this instruction.")).toBeVisible();
    await page.getByText("Record letter issued", { exact: true }).click();
    await page.getByText("Attach issued agreement PDF", { exact: true }).click();
    await page.getByLabel("Issued PDF file").setInputFiles(issuedPdf);
    await page.getByLabel("I reviewed this issued agreement PDF.").check();

    const uploaded = await waitForOperation(page, "document.create", () => page.getByRole("button", { name: "Attach PDF", exact: true }).click());
    expect(uploaded.status(), await uploaded.text()).toBe(200);
    const { result: { document: original } } = await uploaded.json() as { result: { document: { id: string; digest: string; revision: number } } };
    expect(original.digest).toBe(createHash("sha256").update(issuedPdf.buffer).digest("base64url"));
    await page.getByRole("combobox", { name: "Issued agreement PDF", exact: true }).selectOption(original.id);
    await page.getByLabel("Agreement date", { exact: true }).fill(yesterday);
    await page.getByRole("checkbox", { name: "Marketing", exact: true }).check();
    await page.getByLabel("Authority starts on").fill(yesterday);
    await page.getByLabel("Template reference").fill("synthetic-seller-engagement-template");
    await page.getByLabel("Template revision").fill("1");
    await page.getByLabel("Template SHA-256").fill(createHash("sha256").update("Synthetic seller engagement template").digest("hex"));
    await page.getByLabel("Input snapshot SHA-256").fill(createHash("sha256").update(`Synthetic seller snapshot ${yesterday}`).digest("hex"));
    await page.getByLabel("I confirm this is the agreement letter that was issued.").check();
    const recorded = await waitForOperation(page, "mandate.issue", () => page.getByRole("button", { name: "Record issue" }).click());
    expect(recorded.status(), await recorded.text()).toBe(200);
    const { result: { id: mandateId } } = await recorded.json() as { result: { id: string } };
    await browserExpect(page.getByRole("heading", { name: "Awaiting signed copy" })).toBeVisible();

    await page.page().close();
    page = await openOfficePanel(context, primaryAgency, route);
    await page.getByText("Engagement letters", { exact: true }).click();
    const pending = page.locator("section").filter({ has: page.getByRole("heading", { name: "Awaiting signed copy" }) });
    await pending.getByText("Attach signed agreement PDF", { exact: true }).click();
    await pending.getByLabel("Signed PDF file").setInputFiles(signedPdf);
    await pending.getByLabel("I reviewed this signed agreement PDF.").check();
    const attached = await waitForOperation(page, "mandate.signed_document.upload", () => pending.getByRole("button", { name: "Attach PDF", exact: true }).click());
    expect(attached.status(), await attached.text()).toBe(200);
    const { result: { document: signed } } = await attached.json() as { result: { document: { id: string; digest: string; sourceReference: string } } };
    expect(signed.id).not.toBe(original.id);
    expect(signed.digest).toBe(createHash("sha256").update(signedPdf.buffer).digest("base64url"));
    expect(signed.sourceReference).toBe(`mandate:${mandateId}:issued:${original.id}:${String(original.revision)}:${original.digest}`);

    await pending.getByText("Verify signed copy", { exact: true }).click();
    await pending.getByRole("combobox", { name: "Signed agreement PDF", exact: true }).selectOption(signed.id);
    await pending.getByLabel("Signed copy received (Irish time)").fill(`${yesterday}T12:00`);
    await pending.getByLabel(/Signature date for Synthetic Seller/u).fill(yesterday);
    await pending.getByLabel(/I verified that every required signatory/u).check();
    const verified = await waitForOperation(page, "mandate.execute", () => pending.getByRole("button", { name: "Record verification" }).click());
    expect(verified.status(), await verified.text()).toBe(200);

    await page.page().close();
    page = await openOfficePanel(context, primaryAgency, route);
    await page.getByText("Engagement letters", { exact: true }).click();
    await browserExpect(page.getByRole("heading", { name: "Signed and verified" })).toBeVisible();
    await browserExpect(page.getByText("Signed copy received", { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
}, 60_000);

test("generates an agreement from an agency-reviewed template and files the fixed issue copy", async () => {
  const signerNames = ["Synthetic Joint Seller One", "Synthetic Joint Seller Two"];
  const clients = await Promise.all(signerNames.map((name, index) => seedOperation<{ id: string }>("record.create", {
    kind: "person", data: crmHelpers!.draftPerson(name),
  }, `browser-joint-seller-${String(index)}`)));
  const data = propertyData();
  const jointProperty = await seedOperation<{ id: string }>("record.create", { kind: "property", data: {
    ...data, internalReference: "QUAL-CRM-3", address: { ...data.address, lines: ["45 Qualification Terrace"] },
  } }, "browser-joint-mandate-property");
  const jointInstruction = await seedOperation<{ id: string }>("record.create", { kind: "instruction", data: {
    ...instructionData(jointProperty.id, clients[0]!.id, "sale"), clientPartyIds: clients.map(client => client.id),
  } }, "browser-joint-mandate-instruction");
  await activateInstruction(jointInstruction.id, "browser-joint-mandate");
  const context = await authenticatedContext(primaryUser);
  try {
    await qualifyGeneratedMandate({
      signerNames,
      openPanel: () => openOfficePanel(context, primaryAgency, `#/properties/${primaryAgency}/${jointProperty.id}/instructions/${jointInstruction.id}/documents`),
      readGeneratedDraft: async (documentId) => (await seedOperation<{ contentBase64: string }>(
        "document.content", { documentId }, "browser-mandate-generated-content",
      )).contentBase64,
    });
  } finally {
    await context.close();
  }
});

test("files and verifies a B2 purchasing-client mandate before a property exists", async () => {
  const name = "Synthetic Purchasing Client";
  const person = await seedOperation<{ id: string }>("record.create", {
    kind: "person", data: crmHelpers!.draftPerson(name),
  }, "browser-b2-person");
  const context = await authenticatedContext(primaryUser);
  try {
    await qualifyGeneratedMandate({
      appointmentType: "purchasing_client", signerNames: [name],
      openPanel: () => openOfficePanel(context, primaryAgency, `#/people/${primaryAgency}/${person.id}`),
      readGeneratedDraft: async (documentId) => (await seedOperation<{ contentBase64: string }>("document.content", { documentId }, "browser-b2-content")).contentBase64,
    });
  } finally {
    await context.close();
  }
});

test("classifies legacy agreements as verified current, historical evidence or requiring re-engagement", async () => {
  const context = await authenticatedContext(primaryUser);
  try {
    for (const [index, classification] of (["verified_current", "historical_evidence", "requires_reengagement"] as const).entries()) {
      const clientName = `Synthetic Legacy Client ${String(index + 1)}`;
      const client = await seedOperation<{ id: string }>("record.create", {
        kind: "person", data: crmHelpers!.draftPerson(clientName),
      }, `browser-legacy-client-${String(index)}`);
      const data = propertyData();
      const property = await seedOperation<{ id: string }>("record.create", { kind: "property", data: {
        ...data, internalReference: `QUAL-LEGACY-${String(index + 1)}`,
        address: { ...data.address, lines: [`${String(70 + index)} Legacy Review Avenue`] },
      } }, `browser-legacy-property-${String(index)}`);
      const instruction = await seedOperation<{ id: string }>("record.create", { kind: "instruction", data: {
        ...instructionData(property.id, client.id, "sale"), clientPartyIds: [client.id],
      } }, `browser-legacy-instruction-${String(index)}`);
      await qualifyLegacyMandate({ classification, clientName,
        openPanel: () => openOfficePanel(context, primaryAgency,
          `#/properties/${primaryAgency}/${property.id}/instructions/${instruction.id}/documents`),
      });
    }
  } finally {
    await context.close();
  }
}, 90_000);

test("runs actual task, enquiry, viewing and offer workflows from the owned UI", async () => {
  const context = await authenticatedContext(primaryUser);
  try {
    const page = await openOfficePanel(context, primaryAgency, `#/properties/${primaryAgency}/${propertyId}/instructions/${saleInstructionId}/work`);
    await browserExpect(page.getByRole("heading", { name: "Instruction context" })).toBeVisible();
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
    await page.getByLabel("Channel").selectOption("Phone");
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

    await offers.getByText("Buyer evidence", { exact: true }).click();
    await offers.getByRole("checkbox", { name: /proof of funds/iu }).check();
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await offers.getByLabel("Request expires").fill(expires.toISOString().slice(0, 16));
    const evidence = await waitForOperation(page, "buyer_evidence.request.create", async () => {
      await offers.getByRole("button", { name: "Record evidence request" }).click();
    });
    expect(evidence.status(), await evidence.text()).toBe(200);
    await browserExpect(offers.getByText(/proof of funds · outstanding/iu)).toBeVisible();
  } finally {
    await context.close();
  }
});

test("starts a letting from real instruction parties and denies the other agency", async () => {
  const context = await authenticatedContext(primaryUser);
  try {
    const page = await openOfficePanel(context, primaryAgency, `#/properties/${primaryAgency}/${propertyId}/instructions/${lettingInstructionId}/work`);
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
    const page = await openOfficePanel(otherContext, secondaryAgency, "#properties");
    await browserExpect(page.getByRole("heading", { name: "Properties", exact: true })).toBeVisible();
    await browserExpect(page.getByText("No properties are available yet.")).toBeVisible();
    await browserExpect(page.getByText("17 Qualification Avenue", { exact: false })).toHaveCount(0);
    const headers = {
      origin,
      "content-type": "application/json",
      "x-office-organisation": secondaryAgency,
    };
    const detail = await otherContext.request.post(`${origin}/api/crm/operations/property.catalogue.get`, {
      headers,
      data: { input: { id: propertyId, includeEditor: true } },
    });
    expect(detail.status()).toBe(404);
    const work = await otherContext.request.post(`${origin}/api/crm/operations/property.work.get`, {
      headers,
      data: { input: { propertyId, instructionId: saleInstructionId } },
    });
    expect(work.status()).toBe(404);
  } finally {
    await otherContext.close();
  }
});

async function seedCommencedLetting(fixture: {
  readonly reference: string;
  readonly address: string;
  readonly rent: number;
  readonly deposit?: number;
  readonly commencement?: string;
  readonly key: string;
  readonly statementWithoutDeductions?: boolean;
}) {
  const data = propertyData();
  const property = await seedOperation<{ id: string }>("record.create", { kind: "property", data: {
    ...data, internalReference: fixture.reference, address: { ...data.address, lines: [fixture.address] },
  } }, `${fixture.key}-property`);
  const record = await seedOperation<{ id: string }>("record.create", {
    kind: "instruction", data: { ...instructionData(property.id, landlordId, "letting"),
      ...(fixture.statementWithoutDeductions ? { agreedFeeCents: 0, feeBasis: "No fee", vatTreatment: "not_applicable" } : {}) },
  }, `${fixture.key}-instruction`);
  const instruction = await activateInstruction(record.id, fixture.key);
  const commencement = fixture.commencement ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  await seedOperation("record.create", { kind: "relationship", data: {
    fromPartyId: tenantId, targetKind: "property", targetId: property.id, role: "applicant", effectiveFrom: commencement,
    effectiveTo: null, capacity: null, authorityEvidenceDocumentIds: [], ownershipShareBasisPoints: null,
  } }, `${fixture.key}-applicant`);
  let letting = await seedOperation<{ id: string; revision: number }>("letting.start", {
    instructionId: instruction.id, instructionExpectedRevision: instruction.revision,
    landlordPartyIds: [landlordId], tenantPartyIds: [tenantId], agreedRentCents: fixture.rent, rentFrequency: "month",
    depositCents: fixture.deposit ?? null, intendedCommencementDate: commencement, termDescription: "Synthetic monthly tenancy",
  }, `${fixture.key}-letting`);
  const [issuedPdf, signedPdf, handoverPdf] = await Promise.all([
    syntheticAgreement("Issued landlord agreement.pdf", "Synthetic landlord agreement"),
    syntheticAgreement("Signed landlord agreement.pdf", "Synthetic signed landlord agreement"),
    syntheticAgreement("Handover record.pdf", "Synthetic handover record"),
  ]);
  const attachment = { ownerKind: "instruction", ownerId: instruction.id,
    contentType: "application/pdf", accessLevel: "restricted", verificationStatus: "reviewed" };
  const original = (await seedOperation<{ document: { id: string; revision: number; digest: string } }>("document.create", {
    ...attachment, classification: "agreement", source: "mandate_issued_pdf",
    filename: issuedPdf.name, contentBase64: issuedPdf.buffer.toString("base64"),
  }, `${fixture.key}-issued`)).document;
  const mandate = await seedOperation<{ id: string; revision: number }>("mandate.issue", {
    appointmentType: "landlord", instructionId: instruction.id, expectedInstructionRevision: instruction.revision,
    agreementDate: commencement, serviceCommencedDate: null, requiredSignatoryPartyIds: [landlordId], templateId: "synthetic-landlord-template", templateVersion: 1,
    authorisedServices: ["letting_handover", "ongoing_management", "rent_collection", "inspections"], authorityStartsOn: commencement, authorityEndsOn: null,
    templateDigest: createHash("sha256").update("Synthetic landlord engagement template").digest("hex"),
    inputSnapshotDigest: createHash("sha256").update(`Synthetic landlord snapshot ${commencement}`).digest("hex"),
    issuedDocumentId: original.id, expectedIssuedDocumentVersion: original.revision, expectedIssuedDocumentDigest: original.digest,
  }, `${fixture.key}-mandate`);
  const signed = (await seedOperation<{ document: { id: string; revision: number; digest: string } }>("mandate.signed_document.upload", {
    id: mandate.id, expectedRevision: mandate.revision, filename: signedPdf.name, contentBase64: signedPdf.buffer.toString("base64"),
  }, `${fixture.key}-signed`)).document;
  const executedMandate = await seedOperation<{ id: string; revision: number }>("mandate.execute", {
    id: mandate.id, expectedRevision: mandate.revision, expectedInstructionRevision: instruction.revision,
    signedDocumentId: signed.id, expectedSignedDocumentVersion: signed.revision, expectedSignedDocumentDigest: signed.digest,
    signedCopyReceivedAt: `${commencement}T12:00:00.000Z`, signatures: [{ partyId: landlordId, signedAt: commencement }],
    verificationDeclaration: "I verified that every required signatory signed a copy of the exact issued mandate document.",
  }, `${fixture.key}-executed`);
  const handover = (await seedOperation<{ document: { id: string } }>("document.create", {
    ...attachment, ownerKind: "letting_transaction", ownerId: letting.id, classification: "correspondence", source: "browser_qualification",
    filename: handoverPdf.name, contentBase64: handoverPdf.buffer.toString("base64"),
  }, `${fixture.key}-evidence`)).document;
  for (const stage of ["checks", "approved", "agreement_signed", "commenced"]) {
    letting = await seedOperation("letting.progress", {
      id: letting.id, expectedRevision: letting.revision, stage,
      ...(stage === "agreement_signed" ? { agreementSignedDate: commencement } : {}),
      ...(stage === "commenced" ? { handoverEvidenceDocumentIds: [handover.id] } : {}),
    }, `${fixture.key}-${stage}`);
  }

  return { property, instruction, mandate: executedMandate, letting, commencement };
}

test("hands over a commenced letting and records a reviewed rent charge", async () => {
  const { property, instruction, mandate } = await seedCommencedLetting({
    reference: "QUAL-CRM-2", address: "32 Qualification Court", rent: 220_000, key: "browser-handover",
  });

  const context = await authenticatedContext(primaryUser);
  try {
    const page = await openOfficePanel(context, primaryAgency, `#/properties/${primaryAgency}/${property.id}/instructions/${instruction.id}/work`);
    await page.getByText("Start managed tenancy", { exact: true }).click();
    await page.getByLabel("Executed landlord mandate").selectOption(mandate.id);
    await page.getByLabel("Rent collection arrangement").selectOption("agency_managed");
    const drafted = await waitForOperation(page, "managed_tenancy.draft", () => page.getByRole("button", { name: "Create tenancy draft" }).click());
    expect(drafted.status(), await drafted.text()).toBe(200);
    await page.getByRole("link", { name: "Open Tenancies" }).click();
    await page.getByRole("link", { name: /32 Qualification Court/u }).click();
    await page.getByLabel(/I verified that the signed landlord mandate/u).check();
    const activated = await waitForOperation(page, "managed_tenancy.activate", () => page.getByRole("button", { name: "Activate tenancy" }).click());
    expect(activated.status(), await activated.text()).toBe(200);
    await page.getByText("Rent charges", { exact: true }).click();
    await page.getByLabel("Total full periods to generate").fill("1");
    await page.getByLabel("Rent due at").selectOption("period_start");
    const preview = await waitForOperation(page, "managed_tenancy.rent_charges.preview", () => page.getByRole("button", { name: "Review charge dates and amounts" }).click());
    expect(preview.status(), await preview.text()).toBe(200);
    await browserExpect(page.getByRole("heading", { name: "Proposed rent periods" })).toBeVisible();
    await page.getByLabel(/I reviewed the rent periods, opening proration/u).check();
    const generated = await waitForOperation(page, "managed_tenancy.rent_charges.generate", () => page.getByRole("button", { name: "Generate rent charges" }).click());
    expect(generated.status(), await generated.text()).toBe(200);
    await browserExpect(page.getByRole("table").getByRole("cell", { name: "€2,200.00" })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("approves a €10,000 opening position and reconciles a single €2,000 rent receipt through Chrome", async () => {
  await qualifyLedgerMonthEnd({ primaryAgency, primaryUser, openingReviewer, openingReviewerWorkspace, landlordId,
    authenticatedContext, openOfficePanel, seedOperation, syntheticAgreement, seedCommencedLetting });
});

test("tracks agency follow-up, RTB deadlines, registration and actual check-out", async () => {
  await qualifyResidentialTenancy({ primaryAgency, primaryUser, authenticatedContext, openOfficePanel,
    seedOperation, syntheticAgreement, seedCommencedLetting });
});
