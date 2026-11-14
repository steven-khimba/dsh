import { useEffect, useMemo, useState } from 'react';
import type { PartyKind, PeopleClient, StaffMember } from '../../adapters/people-client.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { errorMessage } from '../../shared/Status.js';
import { PeopleTabs } from './PeopleTabs.js';

const roleLabels: Readonly<Record<string, string>> = { owner: 'Owner', admin: 'Administrator', member: 'Member' };
const staffEmailHref = (value: string): string | undefined => /^[^\s@]+@[^\s@]+$/u.test(value.trim()) ? `mailto:${value.trim()}` : undefined;
const staffTelephoneHref = (value: string): string | undefined => {
  const number = value.trim().replace(/(?!^)\+/gu, '').replace(/[^\d+]/gu, '');
  return number.replace(/\D/gu, '').length >= 3 ? `tel:${number}` : undefined;
};

export function StaffDirectory({ client, onSelectTab }: {
  readonly client: PeopleClient;
  readonly onSelectTab: (kind: PartyKind) => void;
}) {
  const [staff, setStaff] = useState<readonly StaffMember[]>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    client.staff(controller.signal).then(value => {
      if (!controller.signal.aborted) setStaff(value);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setFailure(errorMessage(error));
    });
    return () => { controller.abort(); };
  }, [client, attempt]);
  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase('en-IE');
    return staff?.filter(member => [member.name, member.email, member.phone, ...member.roles.map(role => roleLabels[role] ?? role)].some(value => value?.toLocaleLowerCase('en-IE').includes(term)));
  }, [staff, query]);
  return <>
    <PageHeader title="Staff" description="Active users in this agency and their organisation roles." />
    <PeopleTabs current="staff" onSelect={tab => { if (tab !== 'staff') onSelectTab(tab); }} />
    <label className="staff-search">Search staff<input type="search" maxLength={320} value={query} onChange={event => { setQuery(event.currentTarget.value); }} placeholder="Name, email, phone or role" /></label>
    {failure ? <><p className="people-error" role="alert">{failure}</p><button type="button" className="people-secondary" onClick={() => { setStaff(undefined); setFailure(undefined); setAttempt(value => value + 1); }}>Try again</button></> : staff === undefined ? <p role="status">Loading staff…</p> : <>
      <p role="status" className="people-status">{visible?.length === 0 ? query.trim() ? 'No staff match this search.' : 'No active staff in this agency.' : `${String(visible?.length)} ${visible?.length === 1 ? 'staff member' : 'staff members'}`}</p>
      <ul className="staff-directory">{visible?.map(member => <li key={member.id}>
        <h2>{member.name}</h2>
        <dl>
          <div><dt>Email</dt><dd>{member.email ? staffEmailHref(member.email) ? <a href={staffEmailHref(member.email)}>{member.email}</a> : member.email : 'Not recorded'}</dd></div>
          <div><dt>Phone</dt><dd>{member.phone ? staffTelephoneHref(member.phone) ? <a href={staffTelephoneHref(member.phone)}>{member.phone}</a> : member.phone : 'Not recorded'}</dd></div>
          <div><dt>Roles</dt><dd>{member.roles.length ? <ul className="staff-roles">{member.roles.map(role => <li key={role}>{roleLabels[role] ?? role}</li>)}</ul> : 'No roles recorded'}</dd></div>
        </dl>
      </li>)}</ul>
    </>}
  </>;
}
