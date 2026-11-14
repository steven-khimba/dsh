import type { PartyKind } from '../../adapters/people-client.js';
import { directory } from './model.js';

export type PeopleTab = PartyKind | 'staff';

/** The tab menu shared by every People screen; Staff selects its own screen. */
export function PeopleTabs({ current, onSelect }: {
  readonly current: PeopleTab;
  readonly onSelect: (tab: PeopleTab) => void;
}) {
  return <nav className="people-tabs" aria-label="People record types">
    {(Object.keys(directory) as PartyKind[]).map(value => <button type="button" aria-current={current === value ? 'page' : undefined} key={value} onClick={() => { onSelect(value); }}>{directory[value].tab}</button>)}
    <button type="button" aria-current={current === 'staff' ? 'page' : undefined} onClick={() => { onSelect('staff'); }}>Staff</button>
  </nav>;
}
