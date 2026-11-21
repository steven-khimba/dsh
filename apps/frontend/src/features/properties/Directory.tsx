import { useEffect, useRef, useState, type ReactNode, type SubmitEvent } from "react";
import type {
  CataloguePage,
  CatalogueProperty,
  PropertyClient,
} from "../../adapters/property-client.js";
import { OfficeRequestError } from "../../adapters/office-client.js";
import { PageHeader } from "../../shared/PageHeader.js";
import type { FeatureProps } from "../../contracts/application.js";
import { GhostIconButton, GhostIconLink } from "../../shared/GhostIconButton.js";
import {
  humanise,
  propertyHash,
  propertyPriceLabel,
  propertyStatusLabel,
  safeHttpsUrl,
} from "./model.js";
import { errorMessage, Status } from "./internal.js";

const PAGE_SIZE = 24;

function PropertyPlaceholders() {
  return <>
    <p className="visually-hidden" role="status">Loading properties…</p>
    <div className="property-grid" aria-hidden="true">
      {Array.from({ length: PAGE_SIZE }, (_, index) => <div className="property-card property-card--placeholder" key={index}>
        <div className="property-card__image" />
        <div className="property-card__body">
          <span className="property-placeholder-line property-placeholder-line--type" />
          <span className="property-placeholder-line property-placeholder-line--title" />
          <span className="property-placeholder-line property-placeholder-line--address" />
          <span className="property-placeholder-line property-placeholder-line--facts" />
          <span className="property-card__footer"><span className="property-placeholder-line property-placeholder-line--price" /><span className="property-placeholder-line property-placeholder-line--action" /></span>
        </div>
      </div>)}
    </div>
  </>;
}

function speculativeReadsAllowed(): boolean {
  const connection = (
    navigator as Navigator & {
      readonly connection?: { readonly saveData?: boolean };
    }
  ).connection;
  return connection?.saveData !== true;
}

function PropertyCard({
  property,
  organisationId,
  onOpen,
  onPrefetch,
}: {
  readonly property: CatalogueProperty;
  readonly organisationId: string;
  readonly onOpen: (property: CatalogueProperty, href: string) => void;
  readonly onPrefetch: (property: CatalogueProperty) => void;
}) {
  const image = safeHttpsUrl(property.primaryImageUrl);
  const href = propertyHash(organisationId, property.id);
  return (
    <a
      className={`property-card${image ? "" : " property-card--no-image"}`}
      href={href}
      onPointerEnter={() => {
        if (speculativeReadsAllowed()) onPrefetch(property);
      }}
      onFocus={() => {
        if (speculativeReadsAllowed()) onPrefetch(property);
      }}
      onClick={(event) => {
        event.preventDefault();
        onOpen(property, href);
      }}
    >
      <span className="property-card__image">
        {image ? <img src={image} alt="" loading="lazy" decoding="async" /> : <span aria-hidden="true">⌂</span>}
        <small>{propertyStatusLabel(property)}</small>
      </span>
      <span className="property-card__body">
        <span className="property-card__type">
          {humanise(property.subtype ?? property.category ?? "Property")}
        </span>
        <strong>{property.title}</strong>
        {property.address && property.address !== property.title ? (
          <span className="property-card__address">{property.address.replace(/,\s*IE\s*$/i, "")}</span>
        ) : null}
        <span className="property-card__facts">
          {property.bedrooms !== null ? <span aria-label={`${String(property.bedrooms)} bedrooms`}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 18v-7m18 7v-7M3 15h18M5 11V7a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v4M3 11h18M8 8h3m2 0h3" /></svg>
            {property.bedrooms}
          </span> : null}
          {property.bathrooms !== null ? <span aria-label={`${String(property.bathrooms)} bathrooms`}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12h18v2a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5v-2ZM6 12V5a2 2 0 0 1 4 0M7 19l-1 2m11-2 1 2" /></svg>
            {property.bathrooms}
          </span> : null}
        </span>
        <span className="property-card__footer">
          <span>{propertyPriceLabel(property)}</span>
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
  registerNavigation,
  active = true,
  refreshToken = 0,
  onOpen,
  onPrefetch,
  onAccessLost,
}: {
  readonly client: PropertyClient;
  readonly organisationId: string;
  readonly onNavigate: FeatureProps["onNavigate"];
  readonly canCreate: boolean;
  readonly registerNavigation?: ReactNode;
  readonly active?: boolean;
  readonly refreshToken?: number;
  readonly onOpen?: (property: CatalogueProperty, href: string) => void;
  readonly onPrefetch?: (property: CatalogueProperty) => void;
  readonly onAccessLost?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [view, setView] = useState<"list" | "gallery">("list");
  const [cursor, setCursor] = useState<{ readonly scope: string; readonly value: string }>();
  const [refresh, setRefresh] = useState(0);
  const requestVersion = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);
  const completedLoad = useRef<{
    readonly client: PropertyClient;
    readonly key: string;
  } | undefined>(undefined);
  const scope = JSON.stringify([
    organisationId,
    archivedOnly,
    appliedQuery,
    refreshToken,
  ]);
  const after = cursor?.scope === scope ? cursor.value : undefined;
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
  useEffect(() => {
    if (!active) return;
    const loadKey = `${scope}\u0000${after ?? ""}\u0000${String(refresh)}\u0000${String(refreshToken)}`;
    if (
      completedLoad.current?.client === client &&
      completedLoad.current.key === loadKey
    )
      return;
    const version = ++requestVersion.current;
    const controller = new AbortController();
    client
      .list({
        limit: PAGE_SIZE,
        ...(appliedQuery ? { query: appliedQuery } : {}),
        ...(archivedOnly ? { archivedOnly: true } : {}),
        ...(after ? { after } : {}),
      }, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && version === requestVersion.current) {
          completedLoad.current = { client, key: loadKey };
          setCatalogue((current) => {
            const previous = after && current.client === client && current.scope === scope ? current.page : undefined;
            const ids = new Set(previous?.properties.map((property) => property.id) ?? []);
            const properties = previous ? [...previous.properties, ...value.properties.filter((property) => !ids.has(property.id))] : value.properties;
            return { client, scope, page: { ...value, properties }, loading: false,
              failure: after && value.next === after ? "Could not load more properties. Please try again." : "" };
          });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && version === requestVersion.current) {
          completedLoad.current = { client, key: loadKey };
          const accessLost = error instanceof OfficeRequestError &&
            ([401, 403].includes(error.status) || error.code === "organisation_changed");
          if (accessLost) onAccessLost?.();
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
      controller.abort();
    };
  }, [
    active,
    after,
    appliedQuery,
    archivedOnly,
    client,
    onAccessLost,
    refresh,
    refreshToken,
    scope,
  ]);
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextQuery = query.trim();
    setCursor(undefined);
    if (nextQuery === appliedQuery) {
      markRefreshing();
      setRefresh((value) => value + 1);
    }
    else setAppliedQuery(nextQuery);
  };
  const page = visible.page;
  useEffect(() => {
    const element = sentinel.current;
    if (!element || !active || visible.loading || visible.failure || !page?.next || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setCatalogue((current) => current.client === client && current.scope === scope
          ? { ...current, loading: true, failure: "" } : current);
        if (page.next) setCursor({ scope, value: page.next });
      }
    }, { rootMargin: "400px 0px" });
    observer.observe(element);
    return () => { observer.disconnect(); };
  }, [active, client, page?.next, scope, visible.failure, visible.loading]);
  return (
    <section className="property-directory" aria-labelledby="properties-title">
      <PageHeader id="properties-title" title="Properties" mobileShellTitle />
      {registerNavigation}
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
        <div className="property-directory__actions">
        {canCreate ? <GhostIconLink icon="add" label="Add property" className="property-directory__action" href="#properties/new" onClick={(event) => { event.preventDefault(); onNavigate("#properties/new"); }} /> : null}
        <GhostIconButton
          icon="archive"
          className="property-directory__action"
          label={archivedOnly ? "Show current properties" : "Show archived properties"}
          aria-pressed={archivedOnly}
          disabled={visible.loading}
          onClick={() => {
            setArchivedOnly((value) => !value);
            setCursor(undefined);
          }}
        />
        <div className="property-directory__view" role="group" aria-label="Property view">
          <GhostIconButton icon="list" label="List" aria-pressed={view === "list"} onClick={() => { setView("list"); }} />
          <GhostIconButton icon="gallery" label="Gallery" aria-pressed={view === "gallery"} onClick={() => { setView("gallery"); }} />
        </div>
        </div>
      </form>
      {visible.failure ? <Status message={visible.failure} error /> : null}
      {visible.loading && page && !after ? <Status message="Updating properties…" /> : null}
      {!page && visible.loading ? (
        <PropertyPlaceholders />
      ) : !page ? null : page.properties.length === 0 && !page.next ? (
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
          <div className={`property-grid property-grid--${view}`}>
            {page.properties.map((property) => (
              <PropertyCard
                key={property.id}
                property={property}
                organisationId={organisationId}
                onOpen={(property, href) => {
                  if (onOpen) onOpen(property, href);
                  else onNavigate(href);
                }}
                onPrefetch={(property) => {
                  onPrefetch?.(property);
                }}
              />
            ))}
          </div>
          {page.next ? <div ref={sentinel} className="property-directory__more">
            {visible.loading ? <span role="status">Loading more properties…</span> : visible.failure || typeof IntersectionObserver === "undefined" ? <button type="button" onClick={() => {
              markRefreshing();
              if (page.next === after) setRefresh((value) => value + 1);
              else if (page.next) setCursor({ scope, value: page.next });
            }}>{visible.failure ? "Retry loading properties" : "Load more properties"}</button> : null}
          </div> : null}
        </>
      )}
    </section>
  );
}
