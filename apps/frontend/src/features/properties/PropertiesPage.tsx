import { useEffect, useMemo, useRef, useState } from "react";
import {
  createPropertyClient,
  type CatalogueProperty,
} from "../../adapters/property-client.js";
import { canCreateProperty } from "../../contracts/capabilities.js";
import { Directory } from "./Directory.js";
import { PropertyDetail } from "./PropertyDetail.js";
import { Status } from "./internal.js";
import { parsePropertyRoute, propertyResourceKey } from "./model.js";
import type { PropertiesPageProps } from "./types.js";
import "./properties.css";

export function PropertiesPage(props: PropertiesPageProps) {
  const client = useMemo(
    () => createPropertyClient(props.client),
    [props.client],
  );
  const route = parsePropertyRoute(props.hash);
  const organisationId = props.profile.organisationId;
  const canCreate = canCreateProperty(props.profile);
  const [preview, setPreview] = useState<{
    readonly client: typeof client;
    readonly userId: string;
    readonly organisationId: string;
    readonly property: CatalogueProperty;
  }>();
  const [directoryRevision, setDirectoryRevision] = useState(0);
  const directoryScroll = useRef<number | undefined>(undefined);
  const previouslyInRecord = useRef(false);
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
        requestAnimationFrame(() => {
          window.scrollTo({ top });
        });
    }
    previouslyInRecord.current = inRecord;
  }, [route]);
  if (!organisationId)
    return (
      <Status message="Choose an organisation to open Properties." error />
    );
  if (props.hash === "#properties/new") {
    if (!canCreate)
      return (
        <section>
          <h1>Property creation unavailable</h1>
          <p role="alert">Property creation is not enabled for this agency.</p>
          <button
            type="button"
            onClick={() => {
              props.onNavigate("#properties");
            }}
          >
            Back to properties
          </button>
        </section>
      );
    return props.renderCreateProperty?.() ?? null;
  }
  if (route && route.organisationId !== organisationId)
    return (
      <section>
        <h1>Property unavailable</h1>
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
    );
  return (
    <>
      <div hidden={route !== null}>
        <Directory
          key={JSON.stringify([props.profile.user.id, organisationId, "directory"])}
          client={client}
          organisationId={organisationId}
          onNavigate={props.onNavigate}
          active={route === null}
          refreshToken={directoryRevision}
          onPrefetch={(property) => {
            client.prefetch(property.id, props.profile.crmScope === "full");
          }}
          onOpen={(property, href) => {
            directoryScroll.current = window.scrollY;
            window.scrollTo({ top: 0, behavior: "auto" });
            setPreview({
              client,
              userId: props.profile.user.id,
              organisationId,
              property,
            });
            client.prefetch(property.id, props.profile.crmScope === "full");
            props.onNavigate(href);
          }}
          canCreate={canCreate}
          canImportDemo={
            props.profile.crmScope === "catalogue_demo" &&
            ["owner", "admin"].includes(
              props.profile.organisations.find((item) => item.id === organisationId)
                ?.role ?? "",
            )
          }
        />
      </div>
      {route ? (
        <PropertyDetail
          key={JSON.stringify([props.profile.user.id, propertyResourceKey(route)])}
          props={props}
          route={route}
          client={client}
          {...(preview?.client === client &&
          preview.userId === props.profile.user.id &&
          preview.organisationId === organisationId &&
          preview.property.id === route.propertyId
            ? { preview: preview.property }
            : {})}
          onDataChanged={() => {
            setDirectoryRevision((value) => value + 1);
          }}
        />
      ) : null}
    </>
  );
}
