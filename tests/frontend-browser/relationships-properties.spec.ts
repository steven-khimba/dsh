import {
  expect,
  type Page,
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
      await offer
        .locator("summary")
        .filter({ hasText: /^Manage offer$/u })
        .click();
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

