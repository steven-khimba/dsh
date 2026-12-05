import { useEffect, useState } from "react";
import { createPropertyRegisterClient, registerObject, registerRecords, registerText } from "../../adapters/property-register-client.js";
import type { FeatureProps } from "../../contracts/application.js";
import { registerRecordHash } from "../../contracts/property-register-route.js";
import { GhostIconLink } from "../../shared/GhostIconButton.js";
import { VisibilityBadge } from "../../shared/VisibilityBadge.js";

export function TenancyAttention({ client, profile, onNavigate, refreshToken }: Pick<FeatureProps, "client" | "profile" | "onNavigate"> & {
  readonly refreshToken: number;
}) {
  const organisationId = profile.organisationId;
  const staffId = profile.user.id;
  const scope = JSON.stringify([organisationId, staffId]);
  const [snapshot, setSnapshot] = useState<{ readonly scope: string; readonly cases?: readonly ReturnType<typeof registerObject>[] }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!organisationId) return;
    const request = new AbortController();
    const operation = createPropertyRegisterClient(client);
    operation("managed_tenancy.cases.due", { agencyId: organisationId, staffId, limit: 6 }, { signal: request.signal })
      .then(value => {
        const result = registerObject(value);
        const cases = registerRecords(result["cases"]).map(registerObject);
        const reminders = result["reminders"] ? registerRecords(result["reminders"]).map(registerObject) : [];
        const items = [...cases, ...reminders].sort((a, b) =>
          (registerText(a["dueOn"]) ?? "").localeCompare(registerText(b["dueOn"]) ?? "")).slice(0, 6);
        if (!request.signal.aborted) setSnapshot({ scope, cases: items });
      })
      .catch(() => { if (!request.signal.aborted) setSnapshot({ scope }); });
    return () => { request.abort(); };
  }, [client, organisationId, staffId, scope, refreshToken, retry]);
  const due = snapshot?.scope === scope ? snapshot : undefined;
  if (!organisationId || !due || due.cases?.length === 0) return null;
  return <section className="today-section" aria-labelledby="today-tenancies">
    <header className="section-heading">
      <div>
        <div className="today-section__title"><h2 id="today-tenancies">Tenancy follow-up</h2><VisibilityBadge visibility="shared" /></div>
        <p className="muted">Tenancy actions due today or overdue</p>
      </div>
      <GhostIconLink className="today-section__action" icon="right" label="View tenancies" href="#properties/tenancies" onClick={event => {
        event.preventDefault();
        onNavigate("#properties/tenancies");
      }} />
    </header>
    {!due.cases ? <button className="text-button" type="button" onClick={() => { setRetry(previous => previous + 1); }}>Retry tenancy follow-up</button> : null}
    {due.cases?.length ? <ul className="work-list">
      {due.cases.map(item => {
        const tenancyId = registerText(item["tenancyId"]);
        const id = registerText(item["id"]);
        if (!id || !tenancyId) return null;
        const href = registerRecordHash("tenancies", organisationId, tenancyId);
        const overdue = item["status"] === "overdue";
        const name = item["caseKind"] === "repair" ? "Repair"
          : item["caseKind"] === "renewal" ? "Renewal evidence"
          : item["caseKind"] === "checkout" ? "Check-out evidence" : "Inspection";
        return <li key={id}>
          <a href={href} onClick={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            event.preventDefault();
            onNavigate(href);
          }}>
            <strong>{name} · {registerText(item["propertyCaption"]) ?? "Tenancy"}</strong>
            <span>{overdue ? "Overdue" : "Due today"} · {registerText(item["dueOn"])}</span>
          </a>
        </li>;
      })}
    </ul> : null}
  </section>;
}
