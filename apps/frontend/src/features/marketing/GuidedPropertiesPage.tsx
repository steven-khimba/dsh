import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createMarketingClient,
  safeMarketingUrl,
  type GuidedPropertyCategory,
  type GuidedPropertyListType,
  type GuidedPropertyWorkflowFilter,
  type GuidedPropertyPage,
  type MarketingProperty,
} from '../../adapters/marketing-client.js';
import { canCreateProperty } from '../../contracts/capabilities.js';
import type { FeatureProps } from '../../contracts/application.js';
import { ErrorNotice } from '../../shared/Status.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { encodeEntityRouteSegment } from '../../contracts/entity-route.js';
import './marketing.css';

const categories: readonly [GuidedPropertyCategory, string][] = [
  ['residential', 'Residential'],
  ['new_homes', 'New Homes'],
  ['commercial', 'Commercial'],
  ['farm', 'Farms'],
  ['stud_farm', 'Stud Farms'],
  ['development_land', 'Development Land'],
];
const listingTypes: readonly [GuidedPropertyListType, string][] = [
  ['sale', 'Sales'], ['letting', 'Lettings'], ['auction', 'Auctions'],
];
const workflowFilters: readonly [GuidedPropertyWorkflowFilter, string][] = [
  ['attention', 'Needs attention'], ['preparation', 'In preparation'], ['review', 'Ready to review'], ['approved', 'Approved'],
];

const message = (error: unknown): string => error instanceof Error ? error.message : 'The property list could not be loaded. Try again.';
const title = (value: string): string => value.replaceAll('_', ' ').replace(/^./u, character => character.toUpperCase());
const categoryLabel = (value: string | null | undefined): string => categories.find(([id]) => id === value)?.[1] ?? 'Uncategorised';
const listingLabel = (property: MarketingProperty): string => property.isAuction ? 'For auction' : property.marketingType === 'letting' ? 'To let' : 'For sale';
const factValue = (property: MarketingProperty, key: string): unknown => {
  const value = property.facts[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as { readonly value?: unknown }).value : value;
};
const displayFact = (value: unknown): string => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const estateDate = (epochSeconds: number): Date => new Date(epochSeconds * 1000);
const propertyDestination = (property: MarketingProperty): 'overview' | 'documents' | 'marketing' => {
  const stage = property.workflow?.stage
    ?? (property.status === 'approved' || property.status === 'campaign_ready' ? 'campaign' : 'details');
  if (stage === 'assets') return 'documents';
  if (stage === 'campaign') return 'marketing';
  return 'overview';
};
const propertyHash = (organisationId: string, property: MarketingProperty): string => `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(property.id)}/${propertyDestination(property)}`;

function PropertyCard({ property, organisationId, onNavigate }: {
  readonly property: MarketingProperty;
  readonly organisationId: string;
  readonly onNavigate: FeatureProps['onNavigate'];
}) {
  const href = propertyHash(organisationId, property), cover = safeMarketingUrl(property.coverPhotoUrl);
  const updated = property.updatedAt ?? property.createdAt;
  const floorArea = factValue(property, 'floorArea');
  const facts = [
    property.bedrooms !== null && property.bedrooms !== undefined ? `${String(property.bedrooms)} beds` : '',
    property.bathrooms !== null && property.bathrooms !== undefined ? `${String(property.bathrooms)} baths` : '',
    displayFact(floorArea),
  ].filter(Boolean);
  const price = property.price === null || property.price === undefined ? 'Price not added' : `€${property.price.toLocaleString('en-IE')}`;
  const action = property.workflow?.action ?? (property.status === 'approved' ? 'View marketing pack' : property.status === 'campaign_ready' ? 'Review marketing' : 'Continue preparation');
  return <li><a className="mk-property-row" href={href} onClick={event => { event.preventDefault(); onNavigate(href); }}>
    {cover ? <img src={cover} alt="" loading="lazy"/> : <span className="mk-file-mark" aria-hidden="true">HOME</span>}
    <span><small>{categoryLabel(property.category)} · {listingLabel(property)}</small><strong>{property.address || 'Untitled property'}</strong><span>{price}{property.priceQualifier ? ` · ${property.priceQualifier}` : ''}</span><small>{facts.length ? facts.join(' · ') : 'Add the property details'}</small></span>
    <span><span className="mk-badge mk-badge--neutral">{title(property.status || 'draft')}</span>{updated !== undefined ? <small>Updated {new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium' }).format(estateDate(updated))}</small> : null}<strong>{action} →</strong></span>
  </a></li>;
}

export function GuidedPropertiesPage(props: FeatureProps) {
  const client = useMemo(() => createMarketingClient(props.client), [props.client]);
  const organisationId = props.profile.organisationId;
  const organisation = props.profile.organisations.find(item => item.id === organisationId);
  const estateEnabled = props.profile.estateAgents?.enabled === true;
  const canEnable = organisation?.role === 'owner' || organisation?.role === 'admin';
  const canCreate = canCreateProperty(props.profile);
  const [query, setQuery] = useState(''), [appliedQuery, setAppliedQuery] = useState('');
  const [type, setType] = useState<GuidedPropertyListType | ''>('');
  const [category, setCategory] = useState<GuidedPropertyCategory | ''>(''), [workflow, setWorkflow] = useState<GuidedPropertyWorkflowFilter | ''>('');
  const [after, setAfter] = useState<string>(), [previous, setPrevious] = useState<readonly (string | undefined)[]>([]);
  const [result, setResult] = useState<{ readonly key: string; readonly page?: GuidedPropertyPage; readonly failure?: string }>();
  const [retry, setRetry] = useState(0);
  const [enabling, setEnabling] = useState(false), [setupFailure, setSetupFailure] = useState<string>();
  const generation = useRef(0), activeRequest = useRef<AbortController | undefined>(undefined);
  const requestKey = `${appliedQuery}\n${type}\n${category}\n${workflow}\n${after ?? ''}\n${String(retry)}`;
  const currentResult = result?.key === requestKey ? result : undefined;
  const page = currentResult?.page, failure = currentResult?.failure, pending = currentResult === undefined;
  const searchPending = query.trim() !== appliedQuery;
  useEffect(() => {
    if (query.trim() === appliedQuery) return;
    const timer = setTimeout(() => {
      setAppliedQuery(query.trim());
      setAfter(undefined);
      setPrevious([]);
    }, 250);
    return () => { clearTimeout(timer); };
  }, [appliedQuery, query]);
  useEffect(() => {
    if (!organisationId || !estateEnabled) return;
    const controller = new AbortController(), current = ++generation.current;
    activeRequest.current?.abort(); activeRequest.current = controller;
    client.listProperties({ limit: 24, ...(appliedQuery ? { query: appliedQuery } : {}), ...(type ? { type } : {}), ...(category ? { category } : {}), ...(workflow ? { workflow } : {}), ...(after ? { after } : {}) }, controller.signal)
      .then(value => { if (current === generation.current && !controller.signal.aborted) setResult({ key: requestKey, page: value }); })
      .catch((error: unknown) => { if (current === generation.current && !controller.signal.aborted) setResult({ key: requestKey, failure: message(error) }); })
      .finally(() => { if (activeRequest.current === controller) activeRequest.current = undefined; });
    return () => { controller.abort(); };
  }, [after, appliedQuery, category, client, estateEnabled, organisationId, requestKey, retry, type, workflow]);
  if (!organisationId) return <section className="mk-page"><PageHeader title="Properties" /><ErrorNotice message="Choose an organisation to open Properties." /></section>;
  if (!estateEnabled) return <section className="mk-page">
    <PageHeader title="Property marketing" description="Create consistent, reviewable marketing packs for sales, lettings and auctions." />
    <section className="mk-panel"><div><h2>Set up your agency workspace</h2><p>Properties, brand rules and campaign approvals are shared with active members of {organisation?.name ?? 'your agency'}.</p></div>
      {canEnable ? <button className="mk-button" type="button" disabled={enabling} onClick={() => {
        setEnabling(true); setSetupFailure(undefined);
        client.enable().then(props.onProfileChange).catch((error: unknown) => { setSetupFailure(message(error)); }).finally(() => { setEnabling(false); });
      }}>{enabling ? 'Enabling…' : 'Enable for this agency'}</button> : <p className="mk-callout">An agency owner or administrator needs to enable this workspace.</p>}
      {setupFailure ? <ErrorNotice message={setupFailure}/> : null}
    </section>
  </section>;
  const filtered = Boolean(appliedQuery || type || category || workflow);
  const terminalEmpty = page?.properties.length === 0 && !page.next && previous.length === 0;
  const emptyContinuation = page?.properties.length === 0 && !terminalEmpty;
  const resetPage = () => { setAfter(undefined); setPrevious([]); };
  const clearFilters = () => { setQuery(''); setAppliedQuery(''); setType(''); setCategory(''); setWorkflow(''); resetPage(); };
  const add = canCreate ? <button className="mk-button" type="button" onClick={() => { props.onNavigate('#properties/new'); }}>Add property</button> : null;
  return <section className="mk-page" aria-labelledby="guided-properties-title" aria-busy={pending || searchPending}>
    <PageHeader id="guided-properties-title" title="Properties" description="Shared with your agency" actions={add} />
    <div className="mk-directory-tools"><form className="mk-directory-search" role="search" onSubmit={event => { event.preventDefault(); setAppliedQuery(query.trim()); resetPage(); }}>
      <label className="mk-field"><span className="mk-visually-hidden">Search properties</span><input type="search" maxLength={200} placeholder="Search by address…" value={query} onChange={event => { setQuery(event.target.value); }}/></label>
    </form><details className="mk-filter-disclosure" open={filtered}><summary>Filters{filtered ? ` · ${String([type, category, workflow].filter(Boolean).length)}` : ''}</summary><form className="mk-guided-property-filters" onSubmit={event => { event.preventDefault(); }}>
      <label className="mk-field"><span>Property category</span><select value={category} onChange={event => { setCategory(event.target.value as GuidedPropertyCategory | ''); resetPage(); }}><option value="">All categories</option>{categories.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label className="mk-field"><span>Listing type</span><select value={type} onChange={event => { setType(event.target.value as GuidedPropertyListType | ''); resetPage(); }}><option value="">All listing types</option>{listingTypes.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label className="mk-field"><span>Preparation status</span><select value={workflow} onChange={event => { setWorkflow(event.target.value as GuidedPropertyWorkflowFilter | ''); resetPage(); }}><option value="">All statuses</option>{workflowFilters.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      {filtered ? <button className="mk-text-button" type="button" onClick={clearFilters}>Clear filters</button> : null}
    </form></details><button className="mk-text-button mk-brand-link" type="button" onClick={() => { props.onNavigate('#agency-brand'); }}>Agency brand</button></div>
    {pending || searchPending ? <p role="status">Updating properties…</p> : null}
    {failure ? <div className="mk-panel"><ErrorNotice message={failure}/><button className="mk-button mk-button--secondary" type="button" onClick={() => { setRetry(value => value + 1); }}>Try again</button></div> : null}
    {!pending && !failure && terminalEmpty && !filtered ? <><div className="mk-panel"><h2>Add your first property</h2><p>Start with an address. Add photographs, documents or a voice note when you are ready.</p>{add}</div><aside className="mk-panel"><h2>Make every property feel like your brand</h2><p>Set your logo, colours and contact details once.</p><button className="mk-button mk-button--secondary" type="button" onClick={() => { props.onNavigate('#agency-brand'); }}>Set up agency brand →</button></aside></> : null}
    {!pending && !failure && terminalEmpty && filtered ? <div className="mk-panel"><h2>No matching properties</h2><p>Try another address or clear your filters to see all properties.</p><button className="mk-button mk-button--secondary" type="button" onClick={clearFilters}>Clear filters</button></div> : null}
    {!pending && !failure && emptyContinuation ? <div className="mk-panel"><p>No properties were found on this page. Continue through the remaining properties or return to the previous page.</p></div> : null}
    {!pending && !failure && page && page.properties.length > 0 ? <>
      <div className="mk-panel-heading"><p>{page.properties.length} {page.properties.length === 1 ? 'property' : 'properties'}{filtered ? ' found' : ''}</p>{filtered ? <button className="mk-text-button" type="button" onClick={clearFilters}>Clear filters</button> : null}</div>
      <ul className="mk-list" aria-label="Properties">{page.properties.map(property => <PropertyCard key={property.id} property={property} organisationId={organisationId} onNavigate={props.onNavigate}/>)}</ul>
    </> : null}
    {!pending && !failure && page && (previous.length > 0 || page.next) ? <nav className="mk-actions" aria-label="Property pages"><GhostIconButton type="button" icon="left" label="Previous page" disabled={!previous.length} onClick={() => { const next = previous.at(-1); setPrevious(values => values.slice(0, -1)); setAfter(next); }}/><span>Page {previous.length + 1}</span><GhostIconButton type="button" icon="right" label="Next page" disabled={!page.next} onClick={() => { if (!page.next) return; setPrevious(values => [...values, after]); setAfter(page.next); }}/></nav> : null}
  </section>;
}
