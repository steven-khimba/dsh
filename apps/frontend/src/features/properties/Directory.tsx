import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
  CataloguePage,
  CatalogueProperty,
  PropertyClient,
} from "../../adapters/property-client.js";
import { OfficeRequestError } from "../../adapters/office-client.js";
import type { FeatureProps } from "../../contracts/application.js";
import { GhostIconButton } from "../../shared/GhostIconButton.js";
import { humanise, propertyHash, safeHttpsUrl } from "./model.js";
import { errorMessage, Status } from "./internal.js";

function PropertyCard({
  property,
  organisationId,
  onNavigate,
}: {
  readonly property: CatalogueProperty;
  readonly organisationId: string;
  readonly onNavigate: FeatureProps["onNavigate"];
}) {
  const image = safeHttpsUrl(property.primaryImageUrl);
  const href = propertyHash(organisationId, property.id);
  return (
    <a
      className="property-card"
      href={href}
      onClick={(event) => {
        event.preventDefault();
        onNavigate(href);
      }}
    >
      <span className="property-card__image">
        {image ? <img src={image} alt="" /> : <span aria-hidden="true">⌂</span>}
        <small>
          {humanise(property.status ?? property.marketingType ?? "Property")}
        </small>
      </span>
      <span className="property-card__body">
        <span className="property-card__type">
          {humanise(property.subtype ?? property.category ?? "Property")}
        </span>
        <strong>{property.title}</strong>
        {property.address && property.address !== property.title ? (
          <span>{property.address}</span>
        ) : null}
        <span className="property-card__facts">
          {property.bedrooms !== null ? `${String(property.bedrooms)} bed` : ""}
          {property.bathrooms !== null
            ? ` · ${String(property.bathrooms)} bath`
            : ""}
        </span>
        <span className="property-card__footer">
          <span>{property.priceDisplay ?? "Price on enquiry"}</span>
          <span>View property →</span>
        </span>
      </span>
    </a>
  );
}

export function Directory({
  client,
  organisationId,
  onNavigate,
  canCreate,
}: {
  readonly client: PropertyClient;
  readonly organisationId: string;
  readonly onNavigate: FeatureProps["onNavigate"];
  readonly canCreate: boolean;
}) {
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([]);
  const [after, setAfter] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const requestVersion = useRef(0);
  const scope = JSON.stringify([
    organisationId,
    archivedOnly,
    appliedQuery,
    after ?? null,
  ]);
  const [catalogue, setCatalogue] = useState<{
    readonly client: PropertyClient;
    readonly scope: string;
    readonly page?: CataloguePage;
    readonly loading: boolean;
    readonly failure: string;
  }>(() => ({ client, scope, loading: true, failure: "" }));
  const visible = catalogue.client === client && catalogue.scope === scope
    ? catalogue
    : { client, scope, loading: true, failure: "" };
  const markRefreshing = () => {
    setCatalogue((current) => current.client === client && current.scope === scope
      ? { ...current, loading: true, failure: "" }
      : current);
  };
  const load = (
    nextAfter: string | undefined,
    nextCursors: readonly (string | undefined)[],
  ) => {
    setAfter(nextAfter);
    setCursors(nextCursors);
  };
  useEffect(() => {
    const version = ++requestVersion.current;
    let active = true;
    client
      .list({
        limit: 24,
        ...(appliedQuery ? { query: appliedQuery } : {}),
        ...(archivedOnly ? { archivedOnly: true } : {}),
        ...(after ? { after } : {}),
      })
      .then((value) => {
        if (active && version === requestVersion.current)
          setCatalogue({ client, scope, page: value, loading: false, failure: "" });
      })
      .catch((error: unknown) => {
        if (active && version === requestVersion.current) {
          const accessLost = error instanceof OfficeRequestError &&
            ([401, 403].includes(error.status) || error.code === "organisation_changed");
          setCatalogue((current) => ({
            client,
            scope,
            ...(!accessLost && current.client === client && current.scope === scope && current.page
              ? { page: current.page }
              : {}),
            loading: false,
            failure: errorMessage(error),
          }));
        }
      });
    return () => {
      active = false;
    };
  }, [after, appliedQuery, archivedOnly, client, refresh, scope]);
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextQuery = query.trim();
    setAfter(undefined);
    setCursors([]);
    if (nextQuery === appliedQuery) {
      markRefreshing();
      setRefresh((value) => value + 1);
    }
    else setAppliedQuery(nextQuery);
  };
  const page = visible.page;
  return (
    <section className="property-directory" aria-labelledby="properties-title">
      <h1 id="properties-title" className="property-directory__title">Properties</h1>
      <form className="property-directory__toolbar" role="search" onSubmit={submit}>
        <label className="visually-hidden" htmlFor="property-query">Search properties</label>
        <div className="property-directory__search">
          <input
            id="property-query"
            type="search"
            placeholder="Search properties"
            maxLength={200}
            value={query}
            onChange={(event) => { setQuery(event.target.value); }}
          />
          <GhostIconButton type="submit" icon="search" label="Search" disabled={visible.loading} />
        </div>
        <GhostIconButton
          icon="archive"
          label={archivedOnly ? "Show current properties" : "Show archived properties"}
          aria-pressed={archivedOnly}
          disabled={visible.loading}
          onClick={() => {
            setArchivedOnly((value) => !value);
            setAfter(undefined);
            setCursors([]);
          }}
        />
        {canCreate ? <GhostIconButton icon="add" label="Add property" onClick={() => { onNavigate("#properties/new"); }} /> : null}
      </form>
      {visible.failure ? <Status message={visible.failure} error /> : null}
      {visible.loading && page ? <Status message="Updating properties…" /> : null}
      {!page && visible.loading ? (
        <Status message="Loading properties…" />
      ) : !page ? null : page.properties.length === 0 ? (
        <Status
          message={
            archivedOnly
              ? "No archived properties found."
              : appliedQuery
                ? "No properties match this search."
                : "No properties are available yet."
          }
        />
      ) : (
        <>
          <div className="property-grid">
            {page.properties.map((property) => (
              <PropertyCard
                key={property.id}
                property={property}
                organisationId={organisationId}
                onNavigate={onNavigate}
              />
            ))}
          </div>
          <nav className="property-pagination" aria-label="Property pages">
            {cursors.length ? (
              <GhostIconButton
                type="button"
                icon="left"
                label="Previous page"
                disabled={visible.loading}
                onClick={() => {
                  const previous = cursors.at(-1);
                  load(previous, cursors.slice(0, -1));
                }}
              />
            ) : null}
            {page.next ? (
              <GhostIconButton
                type="button"
                icon="right"
                label="Next page"
                disabled={visible.loading}
                onClick={() => {
                  load(page.next ?? undefined, [...cursors, after]);
                }}
              />
            ) : null}
          </nav>
        </>
      )}
    </section>
  );
}
