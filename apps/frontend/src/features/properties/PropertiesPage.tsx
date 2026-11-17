import { PageHeader } from '../../shared/PageHeader.js';
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
      <div hidden={route !== null}>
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
          active={route === null}
          refreshToken={directoryRevision}
          onPrefetch={(property) => {
            client.prefetch(property.id, props.profile.crmScope === "full");
          }}
          onAccessLost={clearCachedPropertyAccess}
          onOpen={(property, href) => {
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
      {route ? (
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
