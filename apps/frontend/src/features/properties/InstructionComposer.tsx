import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  RelationshipRecord,
} from "../../adapters/property-client.js";
import { localDateInputValue } from "../../shared/date-time.js";
import { draftInstructionData, humanise } from "./model.js";
import {
  errorMessage,
  formText,
  Status,
  stringValue,
} from "./internal.js";
import {
  preparePendingCreate,
  type PendingCreate,
} from "./pending-create.js";

export function InstructionComposer({
  client,
  property,
  userId,
  onCreated,
}: {
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly userId: string;
  readonly onCreated: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [clients, setClients] = useState<readonly RelationshipRecord[]>([]);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const load = async () => {
      const records: RelationshipRecord[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.listRelationships(property.id, cursor);
        records.push(...page.records);
        cursor = page.nextCursor ?? undefined;
        if (cursor) {
          if (cursors.has(cursor))
            throw new Error("The CRM repeated a relationship page cursor.");
          cursors.add(cursor);
        }
      } while (cursor);
      return records;
    };
    load()
      .then((records) => {
        if (!active) return;
        const today = localDateInputValue();
        setClients(
          records.filter((item) => {
            const role = item.relationship.data["role"];
            const from = item.relationship.data["effectiveFrom"];
            const to = item.relationship.data["effectiveTo"];
            return (
              ["owner", "seller", "landlord"].includes(
                typeof role === "string" ? role : "",
              ) &&
              !(typeof from === "string" && from > today) &&
              !(typeof to === "string" && to < today)
            );
          }),
        );
      })
      .catch((error: unknown) => {
        if (active) setFeedback(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [client, open, property.id]);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingRef.current) return;
    const values = new FormData(event.currentTarget);
    const serviceType = formText(values, "serviceType");
    const clientPartyIds = values
      .getAll("clientPartyId")
      .filter((value): value is string => typeof value === "string");
    if (!clientPartyIds.length) {
      setFeedback("Enter at least one current client People ID.");
      return;
    }
    const intent = {
      propertyId: property.id,
      serviceType,
      saleMethod: formText(values, "saleMethod"),
      clientPartyIds,
      assignedAgentId: userId,
      branchLabel: formText(values, "branchLabel"),
      agencyArrangement: formText(values, "agencyArrangement"),
    };
    pending.current = preparePendingCreate(
      pending.current,
      "instruction",
      intent,
      () => ({
        kind: "instruction",
        data: draftInstructionData({
          ...intent,
          createdAt: new Date().toISOString(),
        }),
      }),
    );
    creatingRef.current = true;
    setCreating(true);
    setFeedback("");
    let createdId: string | undefined;
    try {
      const created = await client.mutate<{ readonly id?: string }>(
        "record.create",
        pending.current.input,
        pending.current.key,
      );
      if (!created.id)
        throw new Error("The CRM did not return the new instruction.");
      createdId = created.id;
      pending.current = undefined;
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
    if (createdId) onCreated(createdId);
  };
  return (
    <div className="instruction-composer">
      <button
        type="button"
        className="secondary"
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        Create instruction
      </button>
      {open ? (
        <form
          onSubmit={(event) => {
            submit(event).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <label>
            Service
            <select name="serviceType" required disabled={creating}>
              <option value="">Choose service</option>
              <option value="sale">Sale</option>
              <option value="letting">Letting</option>
            </select>
          </label>
          <label>
            Sale method
            <select name="saleMethod" disabled={creating}>
              <option value="private_treaty">Private treaty</option>
              <option value="auction_external">External auction</option>
              <option value="tender_external">External tender</option>
            </select>
          </label>
          <label>
            Agency arrangement
            <select name="agencyArrangement" required disabled={creating}>
              <option value="sole">Sole agency</option>
              <option value="joint">Joint agency</option>
              <option value="multiple">Multiple agency</option>
            </select>
          </label>
          <fieldset className="instruction-clients">
            <legend>Client</legend>
            {clients.length ? (
              clients.map((item) => (
                <label key={item.relationship.id}>
                  <input
                    type="checkbox"
                    name="clientPartyId"
                    value={item.party.id}
                    disabled={creating}
                  />
                  <span>
                    {item.party.name} ·{" "}
                    {humanise(stringValue(item.relationship.data, "role"))}
                  </span>
                </label>
              ))
            ) : (
              <p>Add a current owner, seller or landlord relationship first.</p>
            )}
          </fieldset>
          <label>
            Branch
            <input name="branchLabel" maxLength={2000} disabled={creating} />
          </label>
          <Status message={feedback} error={Boolean(feedback)} />
          <button type="submit" disabled={creating}>
            {creating ? "Creating…" : "Create draft instruction"}
          </button>
        </form>
      ) : null}
    </div>
  );
}
