import { useCallback, useMemo, useState } from "react";
import { createPeopleClient } from "../../adapters/people-client.js";
import { createPropertyRegisterClient, loadValuationEnquiryPrefill, registerObject, registerRecord, registerRecords, registerText } from "../../adapters/property-register-client.js";
import type { CatalogueProperty, PropertyClient } from "../../adapters/property-client.js";
import { type propertyRegisterLocation, registerRecordHash } from "../../contracts/property-register-route.js";
import { PageHeader } from "../../shared/PageHeader.js";
import { Status } from "./internal.js";
import { ProspectDetail, ProspectDirectory, ProspectForm, prospectSubject, prospectView } from "./ProspectRegister.js";
import { type RegisterProps, ValuationDetail, ValuationDirectory, ValuationForm, valuationSubject } from "./ValuationRegister.js";
import { RegisterLink, RegisterNavigation, useRegisterResource } from "./register-controls.js";
import { TenancyRegister } from "./TenancyRegister.js";
import type { PropertiesPageProps } from "./types.js";
import "./property-register.css";

function useRegisterProps(props: PropertiesPageProps, propertyClient: PropertyClient, organisationId: string) {
  const office = props.client;
  const readStaff = useCallback((signal: AbortSignal) => createPeopleClient(office).staff(signal), [office]);
  const staff = useRegisterResource(readStaff);
  const operation = useMemo(() => createPropertyRegisterClient(office), [office]);
  const role = props.profile.organisations.find(item => item.id === organisationId)?.role;
  return {
    operation, propertyClient, organisationId, staff: staff.data ?? [], staffFailure: staff.failure,
    administrator: role === "admin" || role === "owner",
    userId: props.profile.user.id, navigate: props.onNavigate, launch: props.onLaunch,
  } satisfies RegisterProps;
}

export interface PropertyRegistersProps {
  readonly props: PropertiesPageProps;
  readonly location: NonNullable<ReturnType<typeof propertyRegisterLocation>>;
  readonly propertyClient: PropertyClient;
  readonly organisationId: string;
}

export function PropertyRegisters({ props, location, propertyClient, organisationId }: PropertyRegistersProps) {
  const register = useRegisterProps(props, propertyClient, organisationId);
  const office = props.client;
  const token = location.prefill;
  const readPrefill = useCallback(async (signal: AbortSignal) => token ? await loadValuationEnquiryPrefill(office, token, signal) : undefined, [office, token]);
  const prefill = useRegisterResource(readPrefill);
  const isProspect = location.register === "prospects";
  const title = location.register === "tenancies" ? "Tenancies" : isProspect ? "Prospects" : "Valuations";
  const directory = `#properties/${location.register}`;
  const done = (id: string) => { props.onNavigate(registerRecordHash(location.register, organisationId, id)); };
  if (location.organisationId && location.organisationId !== organisationId)
    return <section className="property-register">
      <PageHeader title={title} />
      <Status message="This link belongs to another organisation." error />
      <RegisterLink href={directory} navigate={props.onNavigate}>Open {title.toLowerCase()}</RegisterLink>
    </section>;
  if (location.register === "tenancies") return <TenancyRegister
    operation={register.operation} organisationId={organisationId} navigate={props.onNavigate}
    administrator={register.administrator} userId={register.userId} recordId={location.recordId} staff={register.staff} propertyClient={propertyClient} />;
  if (location.create || location.recordId) return <section className="property-register">
    <RegisterLink href={directory} navigate={props.onNavigate}>Back to {title.toLowerCase()}</RegisterLink>
    {location.create ? <>
      <PageHeader title={isProspect ? "New valuation enquiry" : "New valuation case"} />
      {isProspect ? token && prefill.loading ? <Status message="Loading details for review…" /> : <>
        {prefill.failure ? <Status message="The draft details could not be loaded. You can enter them here." error /> : null}
        <ProspectForm props={register} {...(prefill.data ? { prefill: prefill.data } : {})} onDone={done} />
      </> : <ValuationForm props={register} onDone={done} />}
    </> : location.recordId ? isProspect ? <ProspectDetail props={register} id={location.recordId} /> : <ValuationDetail props={register} id={location.recordId} /> : null}
  </section>;
  return <section className="property-register">
    <PageHeader title={title} actions={<RegisterLink href={`${directory}/new`} navigate={props.onNavigate}>{isProspect ? "New enquiry" : "New case"}</RegisterLink>} />
    <RegisterNavigation active={location.register} navigate={props.onNavigate} />
    {isProspect ? <ProspectDirectory props={register} /> : <ValuationDirectory props={register} />}
  </section>;
}

export function PropertyRegisterLinks({ props, client, property }: {
  readonly props: PropertiesPageProps; readonly client: PropertyClient; readonly property: CatalogueProperty;
}) {
  const [open, setOpen] = useState(false);
  const organisationId = props.profile.organisationId;
  if (!organisationId || props.profile.crmScope !== "full") return null;
  return <details className="property-register-section" onToggle={(event) => { setOpen(event.currentTarget.open); }}>
    <summary>Prospects and valuations</summary>
    {open ? <PropertyRegisterLinksBody props={props} client={client} property={property} organisationId={organisationId} /> : null}
  </details>;
}

function PropertyRegisterLinksBody({ props, client, property, organisationId }: {
  readonly props: PropertiesPageProps; readonly client: PropertyClient; readonly property: CatalogueProperty; readonly organisationId: string;
}) {
  const register = useRegisterProps(props, client, organisationId);
  const operation = register.operation;
  const [form, setForm] = useState<"prospect" | "valuation">();
  const pick = { id: property.id, address: property.address || property.title };
  const readProspects = useCallback(async (signal: AbortSignal) => {
    const page = registerObject(await operation("prospect.list", { propertyId: property.id, limit: 25 }, { signal }));
    return { items: registerRecords(page["prospects"]).map(prospectView), next: Boolean(page["next"]) };
  }, [operation, property.id]);
  const readValuations = useCallback(async (signal: AbortSignal) => {
    const page = registerObject(await operation("valuation.case.list", { propertyId: property.id, limit: 25 }, { signal }));
    return { items: registerRecords(page["cases"]).map(registerRecord), next: Boolean(page["next"]) };
  }, [operation, property.id]);
  const prospects = useRegisterResource(readProspects), valuations = useRegisterResource(readValuations);
  return <div className="property-register-property-links">
    <div className="property-register-actions">
      <button type="button" className="secondary" onClick={() => { setForm(form === "prospect" ? undefined : "prospect"); }}>New valuation enquiry</button>
      <button type="button" className="secondary" onClick={() => { setForm(form === "valuation" ? undefined : "valuation"); }}>New valuation case</button>
    </div>
    {form === "prospect" ? <ProspectForm props={register} property={pick} onDone={(id) => { props.onNavigate(registerRecordHash("prospects", organisationId, id)); }} /> : null}
    {form === "valuation" ? <ValuationForm props={register} seed={{ property: pick }} onDone={(id) => { props.onNavigate(registerRecordHash("valuations", organisationId, id)); }} /> : null}
    <div className="property-register-grid">
      <section>
        <h2>Prospects</h2>
        {prospects.loading ? <Status message="Loading prospects…" /> : null}
        {prospects.failure ? <div><Status message={prospects.failure} error /><button type="button" className="secondary" onClick={prospects.refresh}>Retry prospects</button></div> : null}
        {prospects.data?.items.length ? <ul className="property-register-related">{prospects.data.items.map(item => <li key={item.prospect.id}>
          <RegisterLink href={registerRecordHash("prospects", organisationId, item.prospect.id)} navigate={props.onNavigate}>{prospectSubject(item)}</RegisterLink>
        </li>)}</ul> : prospects.data ? <Status message="No linked prospects." /> : null}
        {prospects.data?.next ? <RegisterLink href="#properties/prospects" navigate={props.onNavigate}>Open prospect register</RegisterLink> : null}
      </section>
      <section>
        <h2>Valuations</h2>
        {valuations.loading ? <Status message="Loading valuations…" /> : null}
        {valuations.failure ? <div><Status message={valuations.failure} error /><button type="button" className="secondary" onClick={valuations.refresh}>Retry valuations</button></div> : null}
        {valuations.data?.items.length ? <ul className="property-register-related">{valuations.data.items.map(item => <li key={item.id}>
          <RegisterLink href={registerRecordHash("valuations", organisationId, item.id)} navigate={props.onNavigate}>{valuationSubject(item)}</RegisterLink>
          <span>{registerText(item.data["status"])?.replaceAll("_", " ")}</span>
        </li>)}</ul> : valuations.data ? <Status message="No linked valuations." /> : null}
        {valuations.data?.next ? <RegisterLink href="#properties/valuations" navigate={props.onNavigate}>Open valuation register</RegisterLink> : null}
      </section>
    </div>
  </div>;
}
