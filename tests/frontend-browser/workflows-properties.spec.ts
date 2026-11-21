import {
  expect,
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
  propertyDraftData,
} from "./properties-test-support.js";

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

