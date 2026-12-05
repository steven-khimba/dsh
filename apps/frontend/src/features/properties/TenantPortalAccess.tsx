import { useCallback, useRef, useState } from "react";
import { registerObject, registerRecords, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

type Props = { readonly tenancy: RegisterRecord; readonly operation: PropertyRegisterClient };

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function TenantPortalAccess(props: Props) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Tenant portal access</summary>
    {open ? <TenantInvitations {...props} /> : null}
  </details>;
}

function TenantInvitations({ tenancy, operation }: Props) {
  const mutation = useRegisterMutation(operation);
  const [issued, setIssued] = useState<{ siteId: string; invitationId: string; code: string } | null>(null);
  const draft = useRef<{ siteId: string; tenantPartyId: string; recipientEmail: string; invitationId: string; token: string } | null>(null);
  const read = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("tenant_portal.candidates", { tenancyId: tenancy.id }, { signal }));
    return {
      available: result["available"] === true,
      tenants: registerRecords(result["tenants"]).flatMap(value => {
        const person = registerObject(value);
        const id = registerText(person["id"]), name = registerText(person["name"]);
        return id && name ? [{ id, name }] : [];
      }),
    };
  }, [operation, tenancy.id]);
  const candidates = useRegisterResource(read);
  return <>
    {candidates.loading ? <Status message="Loading current tenants…" /> : null}
    {candidates.failure ? <Status message={candidates.failure} error /> : null}
    {candidates.data && !candidates.data.available ? <Status message="Tenant portal access is unavailable in this workspace." /> : null}
    {candidates.data?.available && candidates.data.tenants.length > 0 && !issued ? <form onSubmit={event => {
      event.preventDefault();
      const input = new FormData(event.currentTarget);
      const tenantPartyId = formText(input, "tenant");
      const siteId = formText(input, "site");
      const recipientEmail = formText(input, "email").toLowerCase();
      const previous = draft.current;
      const identity = previous?.tenantPartyId === tenantPartyId && previous.siteId === siteId && previous.recipientEmail === recipientEmail
        ? previous : { tenantPartyId, siteId, recipientEmail, invitationId: crypto.randomUUID(),
          token: hex(crypto.getRandomValues(new Uint8Array(32))) };
      draft.current = identity;
      mutation.run("tenant_portal.invite", async () => ({
        tenancyId: tenancy.id, tenancyRevision: tenancy.revision, tenantPartyId, siteId, recipientEmail, invitationId: identity.invitationId,
        invitationDigest: hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity.token)))),
      }), () => {
        draft.current = null;
        setIssued({ siteId, invitationId: identity.invitationId, code: `${identity.invitationId}.${identity.token}` });
      }).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <legend>Invite a current tenant</legend>
        <label>Tenant<select name="tenant" required><option value="">Select a tenant</option>
          {candidates.data.tenants.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
        <label>Agency website ID<input name="site" required maxLength={100} /></label>
        <label>Tenant email on CRM record<input name="email" type="email" required maxLength={320} /></label>
        <button type="submit" className="secondary">Create tenant invitation</button>
      </fieldset>
    </form> : null}
    {issued ? <>
      <label>Tenant invitation code<input type="text" readOnly value={issued.code} autoComplete="off"
        onFocus={event => { event.currentTarget.select(); }} /></label>
      <p>Share through the verified contact channel. The tenant enters the code at /account/tenancy within 15 minutes.</p>
    </> : null}
    {candidates.data?.available || issued ? <form onSubmit={event => {
      event.preventDefault();
      const input = new FormData(event.currentTarget);
      mutation.run("tenant_portal.revoke", () => ({
        tenancyId: tenancy.id, siteId: formText(input, "site"), invitationId: formText(input, "invitationId"),
      }), () => { setIssued(null); }).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <legend>Revoke tenant access</legend>
        <label>Website ID<input name="site" required maxLength={100} defaultValue={issued?.siteId ?? ""} key={issued?.siteId} /></label>
        <label>Invitation ID<input name="invitationId" required maxLength={36} defaultValue={issued?.invitationId ?? ""} key={issued?.invitationId} /></label>
        <button type="submit" className="secondary">Revoke tenant access</button>
      </fieldset>
    </form> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
  </>;
}
