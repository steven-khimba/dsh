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
      className="property-card"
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

function DemoCatalogue({
  client,
  onImported,
}: {
  readonly client: PropertyClient;
  readonly onImported: () => void;
}) {
  const [prepared, setPrepared] =
    useState<Awaited<ReturnType<PropertyClient["prepareDemoCatalogue"]>>>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const select = async (file: File | undefined) => {
    setPrepared(undefined);
    if (!file) {
      setFeedback("");
      return;
    }
    setFeedback("Checking the catalogue…");
    try {
      const value = await client.prepareDemoCatalogue(file);
      setPrepared(value);
      setFeedback(
        `${String(value.entries)} Coonan ${value.entries === 1 ? "listing" : "listings"} ready to import.`,
      );
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  const importCatalogue = async () => {
    if (
      !prepared ||
      !confirm(
        `Import ${String(prepared.entries)} Coonan ${prepared.entries === 1 ? "listing" : "listings"} into this organisation’s demo catalogue?`,
      )
    )
      return;
    setBusy(true);
    setFeedback("Importing prepared catalogue…");
    try {
      const result = await client.mutate<{
        readonly reused?: boolean;
        readonly properties?: number;
      }>(
        "demo.catalogue.import",
        prepared.catalogue,
        `coonan:catalogue_demo:${prepared.sha256}`,
      );
      const count = result.properties ?? prepared.entries;
      setPrepared(undefined);
      setFeedback(
        result.reused
          ? `${String(count)} Coonan listings already imported.`
          : `Imported ${String(count)} Coonan listings.`,
      );
      onImported();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="property-panel demo-catalogue">
      <summary>Import Coonan demo catalogue</summary>
      <label>
        Prepared Coonan catalogue (JSON, up to 2 MiB)
        <input
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={(event) => {
            select(event.target.files?.[0]).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        />
      </label>
      <Status
        message={feedback}
        error={Boolean(
          feedback &&
            !feedback.includes("ready") &&
            !feedback.includes("Imported") &&
            !feedback.includes("already imported"),
        )}
      />
      <button
        type="button"
        className="secondary"
        disabled={!prepared || busy}
        onClick={() => {
          importCatalogue().catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        Import Coonan listings
      </button>
    </details>
  );
}

export function Directory({
  client,
  organisationId,
  onNavigate,
  canImportDemo,
  canCreate,
  active = true,
  refreshToken = 0,
  onOpen,
  onPrefetch,
  onAccessLost,
}: {
  readonly client: PropertyClient;
  readonly organisationId: string;
  readonly onNavigate: FeatureProps["onNavigate"];
  readonly canImportDemo: boolean;
  readonly canCreate: boolean;
  readonly active?: boolean;
  readonly refreshToken?: number;
  readonly onOpen?: (property: CatalogueProperty, href: string) => void;
  readonly onPrefetch?: (property: CatalogueProperty) => void;
  readonly onAccessLost?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [cursors, setCursors] = useState<readonly (string | undefined)[]>([]);
  const [after, setAfter] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const requestVersion = useRef(0);
  const completedLoad = useRef<{
    readonly client: PropertyClient;
    readonly key: string;
  } | undefined>(undefined);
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
    if (!active) return;
    const loadKey = `${scope}\u0000${String(refresh)}\u0000${String(refreshToken)}`;
    if (
      completedLoad.current?.client === client &&
      completedLoad.current.key === loadKey
    )
      return;
    const version = ++requestVersion.current;
    const controller = new AbortController();
    client
      .list({
        limit: 24,
        ...(appliedQuery ? { query: appliedQuery } : {}),
        ...(archivedOnly ? { archivedOnly: true } : {}),
        ...(after ? { after } : {}),
      }, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted && version === requestVersion.current) {
          completedLoad.current = { client, key: loadKey };
          setCatalogue({ client, scope, page: value, loading: false, failure: "" });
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
    <section aria-labelledby="properties-title">
      <header className="properties-heading">
        <div>
          <p className="eyebrow">Properties</p>
          <h1 id="properties-title">Property directory</h1>
          <p>Search your agency’s properties and manage their work.</p>
        </div>
        <div className="property-actions">
          {canCreate ? (
            <a
              className="button"
              href="#properties/new"
              onClick={(event) => {
                event.preventDefault();
                onNavigate("#properties/new");
              }}
            >
              Add property
            </a>
          ) : null}
          <button
            type="button"
            className="secondary"
            aria-pressed={archivedOnly}
            disabled={visible.loading}
            onClick={() => {
              setArchivedOnly((value) => !value);
              setAfter(undefined);
              setCursors([]);
            }}
          >
            {archivedOnly
              ? "Show current properties"
              : "Show archived properties"}
          </button>
        </div>
      </header>
      <form className="property-search" role="search" onSubmit={submit}>
        <label htmlFor="property-query">Search properties</label>
        <div>
          <input
            id="property-query"
            type="search"
            maxLength={200}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
          />
          <button type="submit" disabled={visible.loading}>Search</button>
        </div>
      </form>
      {canImportDemo ? (
        <DemoCatalogue
          client={client}
          onImported={() => {
            markRefreshing();
            setRefresh((value) => value + 1);
          }}
        />
      ) : null}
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
