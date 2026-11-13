import { useMemo } from "react";
import { createPropertyClient } from "../../adapters/property-client.js";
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
  return route ? (
    <PropertyDetail
      key={JSON.stringify([props.profile.user.id, propertyResourceKey(route)])}
      props={props}
      route={route}
      client={client}
    />
  ) : (
    <Directory
      key={JSON.stringify([props.profile.user.id, organisationId, "directory"])}
      client={client}
      organisationId={organisationId}
      onNavigate={props.onNavigate}
      canCreate={canCreate}
      canImportDemo={
        props.profile.crmScope === "catalogue_demo" &&
        ["owner", "admin"].includes(
          props.profile.organisations.find((item) => item.id === organisationId)
            ?.role ?? "",
        )
      }
    />
  );
}
