import { useCallback, useState } from "react";
import { registerObject, registerRecords, registerText, type PropertyRegisterClient } from "../../adapters/property-register-client.js";
import { Status } from "./internal.js";
import { useRegisterResource } from "./register-controls.js";

type Row = ReturnType<typeof registerObject>;
type Kind = "letting_correspondence" | "bank_statement";

function eligible(kind: Kind, document: Row) {
  if (!registerText(document["id"])) return false;
  if (kind === "bank_statement") return document["accessLevel"] === "accounting" && document["contentType"] === "application/pdf";
  return document["accessLevel"] === "restricted"
    && (document["verificationStatus"] === "reviewed" || document["verificationStatus"] === "verified");
}

export function useRegisterEvidenceDocuments(operation: PropertyRegisterClient, kind: Kind, ownerId: string | null | undefined) {
  const ownerKind = kind === "bank_statement" ? "bank_account" : "letting_transaction";
  const classification = kind === "bank_statement" ? "statement" : "correspondence";
  const key = `${kind}:${ownerId ?? ""}`;
  const [paging, setPaging] = useState<{ key: string; cursor: string; previous: readonly Row[] }>();
  const [uploads, setUploads] = useState<{ key: string; documents: readonly Row[] }>();
  const current = paging?.key === key ? paging : undefined;
  const cursor = current?.cursor;
  const load = useCallback(async (signal: AbortSignal) => {
    if (!ownerId) return { documents: [], next: null };
    const result = registerObject(await operation("document.search", {
      ownerKind, ownerId, classification, limit: 100, ...(cursor ? { cursor } : {}),
    }, { signal }));
    const next = registerText(result["nextCursor"]);
    if (next && cursor && next <= cursor) throw new Error("The CRM returned an invalid evidence page.");
    return { documents: registerRecords(result["documents"]).map(registerObject).filter(document => eligible(kind, document)), next };
  }, [classification, cursor, kind, operation, ownerId, ownerKind]);
  const page = useRegisterResource(load);
  const listed = [...(current?.previous ?? []), ...(page.data?.documents ?? [])];
  const filed = uploads?.key === key ? uploads.documents : [];
  const listedIds = new Set(listed.map(document => document["id"]));
  const documents = [...filed.filter(document => !listedIds.has(document["id"])), ...listed];
  const next = page.data?.next;
  return {
    documents, loading: page.loading, failure: page.failure, retry: page.refresh,
    more: next ? () => { setPaging({ key, cursor: next, previous: listed }); } : undefined,
    addUploaded: (response: unknown) => {
      const document = registerObject(registerObject(response)["document"]);
      if (document["ownerId"] !== ownerId || document["ownerKind"] !== ownerKind || document["classification"] !== classification
        || !eligible(kind, document)) throw new Error("The filed document does not match this evidence selection.");
      setUploads(previous => ({ key, documents: [document, ...(previous?.key === key
        ? previous.documents.filter(item => item["id"] !== document["id"]) : [])] }));
    },
  };
}

export function RegisterEvidenceDocumentPages({ documents }: { readonly documents: ReturnType<typeof useRegisterEvidenceDocuments> }) {
  return <>
    {documents.loading ? <Status message="Loading filed evidence…" /> : null}
    {documents.failure ? <>
      <Status message={documents.failure} error />
      <button type="button" className="secondary" onClick={documents.retry}>Retry loading evidence</button>
    </> : null}
    {documents.more ? <button type="button" className="secondary" onClick={documents.more}>Load more filed evidence</button> : null}
  </>;
}
