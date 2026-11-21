import { PageHeader } from '../../shared/PageHeader.js';
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createPropertyClient,
  type CatalogueProperty,
} from "../../adapters/property-client.js";
import { canCreateProperty } from "../../contracts/capabilities.js";
import { propertyRegisterLocation } from "../../contracts/property-register-route.js";
import { loadScreen } from "../../shared/load-screen.js";
import { Directory } from "./Directory.js";
import type { PropertyRegistersProps } from "./PropertyRegisters.js";
import { RegisterNavigation } from "./register-controls.js";
import { Status } from "./internal.js";
import { parsePropertyRoute, propertyResourceKey } from "./model.js";
import type { PropertyDetailProps } from "./PropertyDetail.js";
import type { PropertiesPageProps } from "./types.js";
import "./properties.css";
import "./property-register.css";

const PropertyDetail = loadScreen<PropertyDetailProps>(
  async () => (await import("./PropertyDetail.js")).PropertyDetail,
  ({ preview }) => (
    <section aria-busy="true" data-office-screen-loading>
      <PageHeader title={preview?.title ?? "Property details"} />
      <Status message="Opening property details…" />
    </section>
  ),
  (error, retry, { preview }) => (
    <section>
      <PageHeader title={preview?.title ?? "Property details"} />
      <Status
        message={
          error instanceof Error
            ? error.message
            : "Property details could not be opened."
        }
        error
      />
      <button type="button" onClick={retry}>
        Try again
      </button>
    </section>
  ),
);

const PropertyRegisters = loadScreen<PropertyRegistersProps>(
  async () => (await import("./PropertyRegisters.js")).PropertyRegisters,
  () => <Status message="Opening the property register…" />,
  (error, retry) => <div>
    <Status message={error instanceof Error ? error.message : "The property register could not be opened."} error />
    <button type="button" className="secondary" onClick={retry}>Try again</button>
  </div>,
);

export function PropertiesPage(props: PropertiesPageProps) {
  const organisationId = props.profile.organisationId;
  const organisationRole = props.profile.organisations.find(
    (item) => item.id === organisationId,
  )?.role;
  const capabilityKey = JSON.stringify([
    props.profile.crmScope ?? null,
    props.profile.crmPeopleEnabled === true,
    props.profile.estateAgents?.enabled === true,
    organisationRole ?? null,
  ]);
  const propertyAccess = useMemo(
    () => ({
      identity: capabilityKey,
      client: createPropertyClient(props.client),
    }),
    [capabilityKey, props.client],
  );
  const { client, identity: capabilityIdentity } = propertyAccess;
  const route = parsePropertyRoute(props.hash);
  const register = props.profile.crmScope === "full" ? propertyRegisterLocation(props.hash) : undefined;
  const canCreate = canCreateProperty(props.profile);
  const [preview, setPreview] = useState<{
    readonly client: typeof client;
    readonly userId: string;
    readonly organisationId: string;
    readonly capabilityIdentity: string;
    readonly property: CatalogueProperty;
  }>();
  const [directoryRevision, setDirectoryRevision] = useState(0);
  const directoryScroll = useRef<number | undefined>(undefined);
  const previouslyInRecord = useRef(false);
  const clearCachedPropertyAccess = useCallback(() => {
    client.cancelPrefetches();
    setPreview(undefined);
  }, [client]);
  const invalidateDirectoryAccess = useCallback(() => {
    clearCachedPropertyAccess();
    setDirectoryRevision((value) => value + 1);
  }, [clearCachedPropertyAccess]);
  useEffect(
    () => () => {
      client.cancelPrefetches();
    },
    [client],
  );
  useEffect(() => {
    const inRecord = route !== null;
    if (!inRecord && previouslyInRecord.current) {
      const top = directoryScroll.current;
      if (top !== undefined)
        // Let both the retained directory and the account shell finish their
        // return layout before restoring the saved document position.
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            window.scrollTo({ top });
          });
        });
    }
    previouslyInRecord.current = inRecord;
  }, [route]);
  if (!organisationId)
    return (
      <div className="properties-page">
        <Status message="Choose an organisation to open Properties." error />
      </div>
    );
  if (props.hash === "#properties/new") {
    if (!canCreate)
      return (
        <div className="properties-page">
          <section>
            <PageHeader title="Property creation unavailable" />
            <p role="alert">Property creation is not enabled for this agency.</p>
            <button
              type="button"
              data-office-back
              onClick={() => {
                props.onNavigate("#properties");
              }}
            >
              Back to properties
            </button>
          </section>
        </div>
      );
    return (
      <div className="properties-page">
        {props.renderCreateProperty?.() ?? null}
      </div>
    );
  }
  if (route && route.organisationId !== organisationId)
    return (
      <div className="properties-page">
        <section>
          <PageHeader title="Property unavailable" />
          <p>This link belongs to another organisation.</p>
          <button
            type="button"
            onClick={() => {
              props.onNavigate("#properties");
            }}
          >
            Back to properties
          </button>
        </section>
      </div>
    );
  return (
    <div className="properties-page">
      <div hidden={route !== null || register !== undefined}>
        <Directory
          key={JSON.stringify([
            props.profile.user.id,
            organisationId,
            capabilityIdentity,
            "directory",
          ])}
          client={client}
          organisationId={organisationId}
          onNavigate={props.onNavigate}
          active={route === null && register === undefined}
          registerNavigation={props.profile.crmScope === "full" ? <RegisterNavigation active="directory" navigate={props.onNavigate} /> : undefined}
          refreshToken={directoryRevision}
          onPrefetch={(property) => {
            PropertyDetail.preload();
            client.prefetch(property.id, props.profile.crmScope === "full");
          }}
          onAccessLost={clearCachedPropertyAccess}
          onOpen={(property, href) => {
            PropertyDetail.preload();
            directoryScroll.current = window.scrollY;
            window.scrollTo({ top: 0, behavior: "auto" });
            setPreview({
              client,
              userId: props.profile.user.id,
              organisationId,
              capabilityIdentity,
              property,
            });
            client.prefetch(property.id, props.profile.crmScope === "full");
            props.onNavigate(href);
          }}
          canCreate={canCreate}
        />
      </div>
      {register ? <PropertyRegisters
        key={JSON.stringify([props.profile.user.id, organisationId, capabilityIdentity, register.hash])}
        props={props} location={register} propertyClient={client} organisationId={organisationId}
      /> : route ? (
        <PropertyDetail
          key={JSON.stringify([
            props.profile.user.id,
            capabilityIdentity,
            propertyResourceKey(route),
          ])}
          props={props}
          route={route}
          client={client}
          {...(preview?.client === client &&
          preview.userId === props.profile.user.id &&
          preview.organisationId === organisationId &&
          preview.capabilityIdentity === capabilityIdentity &&
          preview.property.id === route.propertyId
            ? { preview: preview.property }
            : {})}
          onDataChanged={() => {
            setDirectoryRevision((value) => value + 1);
          }}
          onAccessLost={invalidateDirectoryAccess}
        />
      ) : null}
    </div>
  );
}
