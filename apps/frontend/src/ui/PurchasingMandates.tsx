import { useMemo, useState } from 'react';
import type { FeatureProps } from '../contracts/application.js';
import type { PartyRecord } from '../adapters/people-client.js';
import { createPropertyClient } from '../adapters/property-client.js';
import { PurchasingClientMandatePanel } from '../features/properties/MandatePanel.js';
import './purchasing-mandates.css';

export function PurchasingMandates({ officeClient, organisationId, record, administrator }: {
  readonly officeClient: FeatureProps['client'];
  readonly organisationId: string;
  readonly record: PartyRecord;
  readonly administrator: boolean;
}) {
  const client = useMemo(() => createPropertyClient(officeClient), [officeClient]);
  const [arrangement, setArrangement] = useState<'sole' | 'joint' | 'multiple'>('sole');

  return <section className="people-section people-purchasing-mandates" aria-label="Purchasing-client agreements">
    <h2>Purchasing-client agreements</h2>
    <p>Prepare a B2 appointment for this person before a property is selected.</p>
    {administrator && !record.archivedAt ? <label>Agency arrangement
      <select value={arrangement} onChange={event => {
        const value = event.currentTarget.value;
        if (value === 'sole' || value === 'joint' || value === 'multiple') setArrangement(value);
      }}>
        <option value="sole">Sole agency</option>
        <option value="joint">Joint agency</option>
        <option value="multiple">Multiple agency</option>
      </select>
    </label> : null}
    <PurchasingClientMandatePanel key={`${organisationId}:${record.id}:${String(record.revision)}:${arrangement}`}
      client={client} partyId={record.id} arrangement={arrangement} readOnly={Boolean(record.archivedAt)} canAttach={administrator} />
  </section>;
}
