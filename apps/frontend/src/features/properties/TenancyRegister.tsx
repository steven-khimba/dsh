import { useCallback, useState } from "react";
import { registerObject, registerRecord, registerRecords, registerText, type PropertyRegisterClient } from "../../adapters/property-register-client.js";
import { registerRecordHash } from "../../contracts/property-register-route.js";
import type { StaffMember } from "../../adapters/people-client.js";
import { PageHeader } from "../../shared/PageHeader.js";
import { BankReconciliation } from "./BankReconciliation.js";
import { CommercialServiceCharges } from "./CommercialServiceCharges.js";
import { CommercialLeaseDiary } from "./CommercialLeaseDiary.js";
import { TenancyRentCharges } from "./TenancyRentCharges.js";
import { TenancyRentReceipt } from "./TenancyRentReceipt.js";
import { TenancyRentDistribution } from "./TenancyRentDistribution.js";
import { TenancyNlwt } from "./TenancyNlwt.js";
import { TenancyBankReturns } from "./TenancyBankReturns.js";
import { LandlordStatements } from "./LandlordStatements.js";
import { TenantPortalAccess } from "./TenantPortalAccess.js";
import { ResidentialDeadlines } from "./ResidentialDeadlines.js";
import { TenancyOccupation } from "./TenancyOccupation.js";
import { TenancyHandoverRecords } from "./TenancyHandoverRecords.js";
import { TenancyEffectiveChanges } from "./TenancyEffectiveChanges.js";
import { TenancyDepositDisputes } from "./TenancyDepositDisputes.js";
import { TenancyDepositRefund } from "./TenancyDepositRefund.js";
import { TenancyFinancialClose } from "./TenancyFinancialClose.js";
import { TenancyAccountingDeductions } from "./TenancyAccountingDeductions.js";
import { TenancyOperations } from "./TenancyOperations.js";
import { LedgerSetup } from "./LedgerSetup.js";
import { BankStatementIntake } from "./BankStatementIntake.js";
import type { PropertyClient } from "../../adapters/property-client.js";
import { OpeningBalanceReview } from "./OpeningBalanceReview.js";
import { Status } from "./internal.js";
import { humanise } from "./model.js";
import { RegisterLink, RegisterNavigation, useRegisterMutation, useRegisterResource } from "./register-controls.js";

const authorityDeclaration = "I verified that the signed landlord mandate authorises ongoing management and the selected rent collection arrangement.";
const eur = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });

interface TenancyRegisterProps {
  readonly operation: PropertyRegisterClient;
  readonly propertyClient: PropertyClient;
  readonly organisationId: string;
  readonly administrator: boolean;
  readonly staff: readonly StaffMember[];
  readonly userId: string;
  readonly navigate: (href: string) => void;
  readonly recordId: string | undefined;
}

function readTenancy(value: unknown) {
  const record = registerRecord(value);
  const view = registerObject(value);
  return { ...record, caption: registerText(view["propertyCaption"]) ?? "Managed tenancy",
    lastOccupiedOn: registerText(view["lastOccupiedOn"]),
    residentialInIreland: view["propertyCategory"] === "residential" && view["propertyCountryCode"] === "IE",
    commercialInIreland: view["propertyCategory"] === "commercial" && view["propertyCountryCode"] === "IE" };
}

export function TenancyRegister(props: TenancyRegisterProps) {
  return props.recordId ? <TenancyDetail {...props} recordId={props.recordId} /> : <TenancyDirectory {...props} />;
}

function TenancyDirectory({ operation, propertyClient, organisationId, navigate, administrator, userId }: TenancyRegisterProps) {
  const [after, setAfter] = useState<string>();
  const load = useCallback(async (signal: AbortSignal) => {
    const result = registerObject(await operation("managed_tenancy.list", { ...(after ? { after } : {}), limit: 30 }, { signal }));
    return { records: registerRecords(result["records"]).map(readTenancy), next: registerText(result["next"]) };
  }, [after, operation]);
  const resource = useRegisterResource(load);

  return <section className="property-register">
    <PageHeader title="Tenancies" />
    <RegisterNavigation active="tenancies" navigate={navigate} />
    {administrator ? <>
      <LedgerSetup operation={operation} propertyClient={propertyClient} />
      <OpeningBalanceReview operation={operation} userId={userId} />
      <BankStatementIntake operation={operation} />
      <BankReconciliation operation={operation} />
      <CommercialServiceCharges operation={operation} userId={userId} />
    </> : null}
    <p>Start a managed tenancy from a commenced letting and its signed landlord mandate.</p>
    {resource.loading ? <Status message="Loading tenancies…" /> : null}
    {resource.failure ? <div>
      <Status message={resource.failure} error />
      <button type="button" className="secondary" onClick={resource.refresh}>Retry</button>
    </div> : null}
    {resource.data ? <>
      {resource.data.records.length ? <ul className="property-register-related">
        {resource.data.records.map(tenancy => <li key={tenancy.id}>
          <RegisterLink href={registerRecordHash("tenancies", organisationId, tenancy.id)} navigate={navigate}>
            {tenancy.caption}
          </RegisterLink>
          <span>{tenancy.lastOccupiedOn ? "Occupation ended" : humanise(registerText(tenancy.data["status"]) ?? "")}</span>
        </li>)}
      </ul> : <Status message="No tenancies on this page." />}
      {after ? <button type="button" className="secondary" onClick={() => { setAfter(undefined); }}>First page</button> : null}
      {resource.data.next ? <button type="button" className="secondary" onClick={() => {
        setAfter(resource.data?.next ?? undefined);
      }}>Next page</button> : null}
    </> : null}
  </section>;
}

function TenancyDetail({ operation, navigate, administrator, staff, userId, recordId }: TenancyRegisterProps & { readonly recordId: string }) {
  const load = useCallback(async (signal: AbortSignal) =>
    readTenancy(await operation("managed_tenancy.get", { id: recordId }, { signal })), [operation, recordId]);
  const resource = useRegisterResource(load);
  const activation = useRegisterMutation(operation);
  const tenancy = resource.data;
  const money = tenancy?.data["agreedRentCents"];
  const status = registerText(tenancy?.data["status"]);

  return <section className="property-register">
    <RegisterLink href="#properties/tenancies" navigate={navigate}>Back to tenancies</RegisterLink>
    <PageHeader title={tenancy?.caption ?? "Managed tenancy"} />
    {resource.loading ? <Status message="Loading tenancy…" /> : null}
    {resource.failure ? <div>
      <Status message={resource.failure} error />
      <button type="button" className="secondary" onClick={resource.refresh}>Retry</button>
    </div> : null}
    {tenancy ? <dl>
      <dt>Status</dt><dd>{humanise(status ?? "")}</dd>
      <dt>Commencement</dt><dd>{registerText(tenancy.data["commencementDate"]) ?? "Unrecorded"}</dd>
      <dt>Contract rent</dt><dd>{typeof money === "number" ? eur.format(money / 100) : "Unrecorded"} {registerText(tenancy.data["rentFrequency"])}</dd>
      <dt>Collection arrangement</dt><dd>{humanise(registerText(tenancy.data["collectionMode"]) ?? "")}</dd>
    </dl> : null}
    {tenancy && status === "active" ? <TenancyRentCharges tenancy={tenancy} administrator={administrator} operation={operation} /> : null}
    {tenancy && status === "active" && administrator && tenancy.data["collectionMode"] === "agency_managed" ?
      <><TenancyRentReceipt tenancy={tenancy} operation={operation} />
        <TenancyAccountingDeductions tenancy={tenancy} operation={operation} />
        <TenancyNlwt tenancy={tenancy} operation={operation} />
        <TenancyRentDistribution tenancy={tenancy} operation={operation} userId={userId} />
        <TenancyBankReturns tenancy={tenancy} operation={operation} />
        <LandlordStatements tenancy={tenancy} operation={operation} /></> : null}
    {tenancy?.residentialInIreland && status === "active" && administrator ? <ResidentialDeadlines tenancy={tenancy} operation={operation} /> : null}
    {tenancy && status === "active" ? <TenancyOccupation tenancy={tenancy} operation={operation} administrator={administrator} /> : null}
    {tenancy?.residentialInIreland && status === "active" && administrator && tenancy.data["collectionMode"] === "agency_managed"
      ? <TenancyFinancialClose tenancy={tenancy} operation={operation} /> : null}
    {tenancy && status === "active" && administrator ? <TenancyHandoverRecords tenancy={tenancy} operation={operation} /> : null}
    {tenancy && status === "active" && administrator ? <TenancyEffectiveChanges tenancy={tenancy} operation={operation} /> : null}
    {tenancy && status === "active" && administrator ? <TenancyDepositDisputes tenancy={tenancy} operation={operation} /> : null}
    {tenancy?.lastOccupiedOn && status === "active" && administrator && tenancy.data["collectionMode"] === "agency_managed"
      ? <TenancyDepositRefund tenancy={tenancy} operation={operation} /> : null}
    {tenancy && status === "active" && administrator && tenancy.data["collectionMode"] !== "record_only" ?
      <TenantPortalAccess tenancy={tenancy} operation={operation} /> : null}
    {tenancy?.commercialInIreland && status === "active" && administrator ? <CommercialLeaseDiary tenancy={tenancy} operation={operation} /> : null}
    {tenancy && status === "active" && tenancy.data["collectionMode"] !== "record_only"
      ? <TenancyOperations tenancy={tenancy} operation={operation} staff={staff} administrator={administrator} /> : null}
    {tenancy && administrator && status === "draft" ? <form onSubmit={event => {
      event.preventDefault();
      activation.run("managed_tenancy.activate", () => ({
        id: tenancy.id, expectedRevision: tenancy.revision, authorityDeclaration,
      }), resource.refresh).catch(() => undefined);
    }}>
      <label><input type="checkbox" required />{authorityDeclaration}</label>
      <Status message={activation.failure ?? ""} error={Boolean(activation.failure)} />
      <button type="submit" disabled={activation.busy}>Activate tenancy</button>
    </form> : null}
  </section>;
}
