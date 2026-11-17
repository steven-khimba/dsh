import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type SyntheticEvent } from 'react';
import { createCalendarClient, type CalendarClient, type CalendarEvent, type CalendarEventFields, type CalendarSource } from '../../adapters/calendar-client.js';
import { OfficeRequestError, type OfficeClient } from '../../adapters/office-client.js';
import type { FeatureProps } from '../../contracts/application.js';
import { usePanelActive } from '../../adapters/panel-activity.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { localDateTimeInputIso, localDateTimeInputValue } from '../../shared/date-time.js';
import { calendarEventId, calendarRouteHash, parseCalendarRoute, type CalendarView } from './route.js';
import './calendar.css';

export type CalendarPageProps = FeatureProps & {
  readonly createClient?: (client: Pick<OfficeClient, 'request'>) => CalendarClient;
};

type EditorState = { readonly event?: CalendarEvent; readonly date: Date; readonly timeSelected?: boolean };
type TimedSegment = {
  readonly event: CalendarEvent;
  readonly startsBefore: boolean;
  readonly endsAfter: boolean;
  readonly top: number;
  readonly height: number;
  readonly column: number;
  readonly columns: number;
};

const dateKey = (date: Date) => `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const formText = (values: FormData, key: string) => {
  const value = values.get(key);
  return typeof value === 'string' ? value : '';
};
const DAY_MILLISECONDS = 24 * 60 * 60 * 1_000;
const calendarDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/u;
const checkedCalendarDate = (value: string): string | undefined => {
  const match = calendarDatePattern.exec(value);
  if (!match) return undefined;
  const instant = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return instant.toISOString().slice(0, 10) === value ? value : undefined;
};
const addCalendarDateDays = (value: string, amount: number): string => {
  const checked = checkedCalendarDate(value);
  if (!checked) throw new RangeError('Enter a valid start and end time.');
  return new Date(Date.parse(`${checked}T00:00:00.000Z`) + amount * DAY_MILLISECONDS).toISOString().slice(0, 10);
};
const nearestUtcCalendarDate = (value: string): string | undefined => {
  const authoredDate = /^(\d{4}-\d{2}-\d{2})T.*[+-]\d{2}:\d{2}$/u.exec(value)?.[1];
  if (authoredDate && checkedCalendarDate(authoredDate)) return authoredDate;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return undefined;
  return new Date(Math.round(instant / DAY_MILLISECONDS) * DAY_MILLISECONDS).toISOString().slice(0, 10);
};
const localCalendarDate = (value: string): Date => {
  const match = calendarDatePattern.exec(value);
  if (!match) return new Date(Number.NaN);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
};
const sameDay = (left: Date, right: Date) => dateKey(left) === dateKey(right);
const monthTitle = (date: Date) => new Intl.DateTimeFormat('en-IE', { month: 'long', year: 'numeric' }).format(date);
const dayTitle = (date: Date) => new Intl.DateTimeFormat('en-IE', { weekday: 'long', day: 'numeric', month: 'long' }).format(date);
const eventTime = (event: CalendarEvent) => event.allDay ? 'All day' : new Intl.DateTimeFormat('en-IE', { hour: '2-digit', minute: '2-digit' }).format(new Date(event.start));
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
const addDays = (date: Date, amount: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + amount);
const startOfWeek = (date: Date) => addDays(startOfDay(date), -((date.getDay() + 6) % 7));
const startOfGrid = (month: Date) => {
  return startOfWeek(new Date(month.getFullYear(), month.getMonth(), 1));
};
export function calendarRange(month: Date) {
  const start = startOfGrid(month), end = addDays(start, 42);
  return { start: start.toISOString(), end: end.toISOString() };
}
export function monthDays(month: Date): readonly Date[] {
  const start = startOfGrid(month);
  return Array.from({ length: 42 }, (_, index) => addDays(start, index));
}

export function calendarEditorInstants(input: {
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly original?: Pick<CalendarEvent, 'start' | 'end'>;
}): { readonly start: string; readonly end: string } {
  if (input.allDay && input.original
    && input.start === calendarEditorStartValue({ allDay: true, start: input.original.start })
    && input.end === calendarEditorEndValue({ allDay: true, end: input.original.end })) {
    return input.original;
  }
  if (input.allDay) {
    const startDate = checkedCalendarDate(input.start.slice(0, 10));
    const inclusiveEndDate = checkedCalendarDate(input.end.slice(0, 10));
    if (!startDate || !inclusiveEndDate) throw new RangeError('Enter a valid start and end time.');
    const endDate = addCalendarDateDays(inclusiveEndDate, 1);
    const start = `${startDate}T00:00:00.000Z`;
    const end = `${endDate}T00:00:00.000Z`;
    if (end <= start) throw new RangeError('The end time must be after the start time.');
    return { start, end };
  }
  const start = localDateTimeInputIso(input.start, input.original?.start);
  const end = localDateTimeInputIso(input.end, input.original?.end);
  if (!start || !end) throw new RangeError('Enter a valid start and end time.');
  if (Date.parse(end) <= Date.parse(start)) throw new RangeError('The end time must be after the start time.');
  return { start, end };
}

export function calendarEditorStartValue(event: Pick<CalendarEvent, 'allDay' | 'start'>): string {
  if (!event.allDay) return localDateTimeInputValue(event.start);
  const startDate = nearestUtcCalendarDate(event.start);
  return startDate ? `${startDate}T00:00` : '';
}

export function calendarEditorEndValue(event: Pick<CalendarEvent, 'allDay' | 'end'>): string {
  if (!event.allDay) return localDateTimeInputValue(event.end);
  const exclusiveEndDate = nearestUtcCalendarDate(event.end);
  return exclusiveEndDate ? `${addCalendarDateDays(exclusiveEndDate, -1)}T00:00` : '';
}

export function calendarEventDayBounds(event: Pick<CalendarEvent, 'allDay' | 'start' | 'end'>): { readonly first: Date; readonly last: Date } {
  if (event.allDay) {
    const firstDate = calendarEditorStartValue(event).slice(0, 10);
    const endDate = calendarEditorEndValue(event).slice(0, 10);
    return {
      first: localCalendarDate(firstDate),
      last: localCalendarDate(endDate < firstDate ? firstDate : endDate),
    };
  }
  return { first: startOfDay(new Date(event.start)), last: startOfDay(new Date(Date.parse(event.end) - 1)) };
}

export function calendarAllDayContinuation(event: Pick<CalendarEvent, 'allDay' | 'start' | 'end'>, day: Date) {
  const bounds = calendarEventDayBounds(event), current = dateKey(day);
  return { startsBefore: dateKey(bounds.first) < current, endsAfter: dateKey(bounds.last) > current };
}

function visibleRange(view: CalendarView, month: Date, selected: Date) {
  if (view === 'month') return calendarRange(month);
  const start = view === 'week' ? startOfWeek(selected) : startOfDay(selected);
  return { start: start.toISOString(), end: addDays(start, view === 'week' ? 7 : 1).toISOString() };
}

type CalendarRange = { readonly start: string; readonly end: string };

export function calendarFetchRange(range: CalendarRange): CalendarRange {
  return {
    start: addDays(new Date(range.start), -1).toISOString(),
    end: addDays(new Date(range.end), 1).toISOString(),
  };
}

const calendarViewRequestKey = (range: CalendarRange, calendarIds: Iterable<string>) =>
  JSON.stringify([range.start, range.end, [...calendarIds]]);

export function calendarEventsInRange(events: readonly CalendarEvent[], range: CalendarRange): readonly CalendarEvent[] {
  const instantStart = Date.parse(range.start), instantEnd = Date.parse(range.end);
  const firstDay = startOfDay(new Date(range.start)), exclusiveLastDay = startOfDay(new Date(range.end));
  return events.filter(event => {
    if (!event.allDay) return Date.parse(event.end) > instantStart && Date.parse(event.start) < instantEnd;
    const bounds = calendarEventDayBounds(event);
    return bounds.last >= firstDay && bounds.first < exclusiveLastDay;
  });
}

function weekTitle(date: Date) {
  const start = startOfWeek(date), end = addDays(start, 6);
  const withYear = new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'long', year: 'numeric' });
  if (start.getFullYear() !== end.getFullYear()) return `${withYear.format(start)}–${withYear.format(end)}`;
  if (start.getMonth() !== end.getMonth()) {
    return `${new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'long' }).format(start)}–${withYear.format(end)}`;
  }
  return `${String(start.getDate())}–${withYear.format(end)}`;
}

export function layoutTimedEvents(day: Date, events: readonly CalendarEvent[]): readonly TimedSegment[] {
  const dayStart = startOfDay(day), dayEnd = addDays(dayStart, 1);
  const raw = events.filter(event => !event.allDay && new Date(event.start) < dayEnd && new Date(event.end) > dayStart)
    .map(event => {
      const start = new Date(event.start), end = new Date(event.end);
      const startMinute = start < dayStart ? 0 : start.getHours() * 60 + start.getMinutes() + start.getSeconds() / 60;
      const rawEndMinute = end >= dayEnd ? 1440 : end.getHours() * 60 + end.getMinutes() + end.getSeconds() / 60;
      return { event, start: startMinute, end: Math.max(startMinute + 1, rawEndMinute) };
    })
    .filter(item => item.end > item.start && item.start < 1440)
    .toSorted((left, right) => left.start - right.start || left.end - right.end);
  const groups: Array<typeof raw> = [];
  let groupEnd = 0;
  for (const item of raw) {
    if (groups.length === 0 || item.start >= groupEnd) groups.push([item]);
    else groups.at(-1)?.push(item);
    groupEnd = groups.at(-1)?.length === 1 ? item.end : Math.max(groupEnd, item.end);
  }
  return groups.flatMap(group => {
    const columnEnds: number[] = [];
    const assigned = group.map(item => {
      let column = columnEnds.findIndex(end => end <= item.start);
      if (column === -1) column = columnEnds.length;
      columnEnds[column] = item.end;
      return { ...item, column };
    });
    const columns = Math.max(1, columnEnds.length);
    return assigned.map(item => ({
      event: item.event,
      startsBefore: new Date(item.event.start) < dayStart,
      endsAfter: new Date(item.event.end) > dayEnd,
      top: (item.start / 1440) * 100,
      height: ((Math.min(1440, item.end) - item.start) / 1440) * 100,
      column: item.column,
      columns,
    }));
  });
}

function EventEditor({ state, sources, timeZone, busy, readOnly, requestError, onClose, onSave, onDelete, onAddTodo }: {
  readonly state: EditorState; readonly sources: readonly CalendarSource[]; readonly timeZone: string; readonly busy: boolean; readonly readOnly: boolean;
  readonly requestError: string;
  readonly onClose: () => void; readonly onSave: (fields: CalendarEventFields) => Promise<void>; readonly onDelete: (() => Promise<void>) | undefined;
  readonly onAddTodo?: FeatureProps['onAddTodo'];
}) {
  const event = state.event;
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  const [validation, setValidation] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const suggestedStart = !state.timeSelected && state.date.getHours() === 0 && state.date.getMinutes() === 0
    ? new Date(state.date.getFullYear(), state.date.getMonth(), state.date.getDate(), 9)
    : state.date;
  const initialStart = event ? calendarEditorStartValue(event) : localDateTimeInputValue(suggestedStart.toISOString());
  const initialEnd = event ? calendarEditorEndValue(event) : localDateTimeInputValue(new Date(suggestedStart.getTime() + 30 * 60_000).toISOString());
  const [allDay, setAllDay] = useState(event?.allDay ?? false);
  const [startValue, setStartValue] = useState(initialStart);
  const [endValue, setEndValue] = useState(initialEnd);
  const selectedDate = checkedCalendarDate(startValue.slice(0, 10));
  const weekStart = startOfWeek(selectedDate ? localCalendarDate(selectedDate) : state.date);
  const editorDays = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
  const moveEventToDay = (day: Date) => {
    if (!selectedDate) return;
    const nextDate = dateKey(day);
    const offset = Math.round((Date.parse(`${nextDate}T00:00:00Z`) - Date.parse(`${selectedDate}T00:00:00Z`)) / DAY_MILLISECONDS);
    setStartValue(`${nextDate}${startValue.slice(10)}`);
    const endDate = checkedCalendarDate(endValue.slice(0, 10));
    if (endDate) setEndValue(`${addCalendarDateDays(endDate, offset)}${endValue.slice(10)}`);
  };
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => { if (readOnly) dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus(); }, [readOnly]);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (confirmDelete) {
      const confirmation = dialog?.querySelector<HTMLDialogElement>('.office-dialog');
      const trapConfirmationFocus = (keyboardEvent: KeyboardEvent) => {
        if (keyboardEvent.key !== 'Tab' || !confirmation) return;
        const focusable = [...confirmation.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')];
        if (focusable.length === 0) return;
        const activeIndex = focusable.findIndex(element => element === document.activeElement);
        const nextIndex = activeIndex === -1 ? 0 : (activeIndex + (keyboardEvent.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
        keyboardEvent.preventDefault(); focusable[nextIndex]?.focus();
      };
      document.addEventListener('keydown', trapConfirmationFocus);
      return () => { document.removeEventListener('keydown', trapConfirmationFocus); };
    }
    const onKeyDown = (keyboardEvent: KeyboardEvent) => {
      if (keyboardEvent.key === 'Escape' && !busy) { keyboardEvent.preventDefault(); closeRef.current(); return; }
      if (keyboardEvent.key !== 'Tab' || !dialog) return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')];
      if (focusable.length === 0) return;
      const activeIndex = focusable.findIndex(element => element === document.activeElement);
      const nextIndex = activeIndex === -1
        ? (keyboardEvent.shiftKey ? focusable.length - 1 : 0)
        : (activeIndex + (keyboardEvent.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
      keyboardEvent.preventDefault();
      focusable[nextIndex]?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('keydown', onKeyDown); };
  }, [busy, confirmDelete]);
  const submit = (formEvent: SyntheticEvent<HTMLFormElement>) => {
    formEvent.preventDefault();
    if (readOnly) return;
    const values = new FormData(formEvent.currentTarget);
    const allDay = values.get('allDay') === 'on';
    const startInput = allDay ? `${formText(values, 'start')}T00:00` : formText(values, 'start');
    const endInput = allDay ? `${formText(values, 'end')}T00:00` : formText(values, 'end');
    let instants: { readonly start: string; readonly end: string };
    try { instants = calendarEditorInstants({ start: startInput, end: endInput, allDay, ...(event && event.allDay === allDay ? { original: event } : {}) }); }
    catch (error) { setValidation(error instanceof Error ? error.message : 'Enter a valid start and end time.'); return; }
    if (!formText(values, 'title').trim()) { setValidation('Enter a title for this event.'); return; }
    setValidation('');
    const fields: CalendarEventFields = {
      calendarId: formText(values, 'calendarId'), title: formText(values, 'title').trim(), allDay,
      ...instants,
      location: formText(values, 'location').trim(), notes: formText(values, 'notes').trim(),
    };
    onSave(fields).catch(() => undefined);
  };
  return <div className="calendar-dialog-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section ref={dialogRef} className="calendar-dialog" role="dialog" aria-modal="true" aria-labelledby="calendar-editor-title" aria-describedby={validation || requestError ? 'calendar-editor-error' : undefined}>
      <header><div><p>{readOnly ? 'Read-only calendar' : event ? 'Calendar event' : 'New calendar event'}</p><h2 id="calendar-editor-title">{readOnly ? 'Event details' : event ? 'Edit event' : 'Add event'}</h2></div><GhostIconButton icon="close" label="Close event editor" onClick={onClose} disabled={busy} /></header>
      <div className="calendar-editor-week" role="group" aria-label="Event week">
        <div className="calendar-editor-week__heading"><span>Event date</span><strong>{weekTitle(weekStart)}</strong></div>
        <div className="calendar-editor-week__days">{editorDays.map(day => <button type="button" key={dateKey(day)} aria-label={`Move event to ${dayTitle(day)}`} aria-pressed={dateKey(day) === selectedDate} disabled={readOnly || busy || !selectedDate} onClick={() => { moveEventToDay(day); }}><span>{new Intl.DateTimeFormat('en-IE', { weekday: 'short' }).format(day)}</span><strong>{day.getDate()}</strong></button>)}</div>
      </div>
      <form onSubmit={submit}>
        <label>Title<input name="title" required autoFocus={!readOnly} disabled={readOnly} defaultValue={event?.title ?? ''} /></label>
        <label>Calendar<select name="calendarId" required disabled={readOnly} defaultValue={event?.calendarId ?? sources[0]?.id}>{sources.map(source => <option key={source.id} value={source.id}>{source.name} · {source.account}</option>)}</select></label>
        <label className="calendar-check"><input name="allDay" type="checkbox" disabled={readOnly} checked={allDay} onChange={change => {
          const next = change.currentTarget.checked;
          if (!next && startValue.slice(0, 10) === endValue.slice(0, 10) && startValue === endValue) {
            const instant = new Date(startValue);
            if (Number.isFinite(instant.getTime())) setEndValue(localDateTimeInputValue(new Date(instant.getTime() + 30 * 60_000).toISOString()));
          }
          setAllDay(next);
        }} /><span>All-day event</span></label>
        <div className="calendar-dialog__dates"><label>Starts<input name="start" type={allDay ? 'date' : 'datetime-local'} required disabled={readOnly} value={allDay ? startValue.slice(0, 10) : startValue} onChange={change => { const value = change.currentTarget.value; setStartValue(allDay && value ? `${value}T00:00` : value); }} /></label><label>Ends<input name="end" type={allDay ? 'date' : 'datetime-local'} required disabled={readOnly} value={allDay ? endValue.slice(0, 10) : endValue} onChange={change => { const value = change.currentTarget.value; setEndValue(allDay && value ? `${value}T00:00` : value); }} /></label></div>
        <p className="calendar-time-zone">Timed events use {timeZone}. All-day dates stay fixed across time zones.{readOnly ? ' This calendar can be viewed but not changed.' : ''}</p>
        <label>Location<input name="location" disabled={readOnly} defaultValue={event?.location ?? ''} /></label>
        <label>Notes<textarea name="notes" rows={3} disabled={readOnly} defaultValue={event?.notes ?? ''} /></label>
        {validation || requestError ? <p id="calendar-editor-error" className="calendar-dialog__error" role="alert">{validation || requestError}</p> : null}
        <footer><div>{!readOnly && onDelete ? <button type="button" className="calendar-button danger ghost" disabled={busy} onClick={() => { setConfirmDelete(true); }}>Delete event</button> : null}{event && onAddTodo ? <button type="button" className="calendar-button ghost" disabled={busy} onClick={() => { onAddTodo({ title: `Follow up on ${event.title}`, source: { type: 'calendar', id: event.id, parentId: event.calendarId } }); }}>Add to To-Do</button> : null}</div>
          <div>{readOnly ? <button type="button" className="calendar-button primary" onClick={onClose}>Close</button> : <><button type="button" className="calendar-button ghost" onClick={onClose} disabled={busy}>Cancel</button><button type="submit" className="calendar-button primary" disabled={busy}>{busy ? 'Saving…' : 'Save event'}</button></>}</div></footer>
      </form>
      {confirmDelete ? <ConfirmDialog open title="Delete calendar event?" confirmLabel="Delete event" destructive busy={busy}
        onClose={() => { if (!busy) setConfirmDelete(false); }} onConfirm={() => { setConfirmDelete(false); onDelete?.().catch(() => undefined); }}>
        <p>This permanently removes “{event?.title}” from its calendar.</p>
      </ConfirmDialog> : null}
    </section>
  </div>;
}

function TimelineView({ view, selected, eventsByDay, sourceById, canWrite, onSelect, onOpen }: {
  readonly view: Exclude<CalendarView, 'month'>;
  readonly selected: Date;
  readonly eventsByDay: ReadonlyMap<string, readonly CalendarEvent[]>;
  readonly sourceById: ReadonlyMap<string, CalendarSource>;
  readonly canWrite: boolean;
  readonly onSelect: (date: Date) => void;
  readonly onOpen: (state: EditorState, trigger?: HTMLElement) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [slotMinutes, setSlotMinutes] = useState<Readonly<Record<string, number>>>({});
  const days = useMemo(() => {
    const start = view === 'week' ? startOfWeek(selected) : startOfDay(selected);
    return Array.from({ length: view === 'week' ? 7 : 1 }, (_, index) => addDays(start, index));
  }, [selected, view]);
  const firstDayKey = dateKey(days[0] ?? selected);
  useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = 7 * 56; }, [firstDayKey, view]);
  return <div className={`calendar-timeline calendar-timeline--${view}`} aria-label={`${view === 'week' ? 'Week' : 'Day'} view`} style={{ '--calendar-days': String(days.length) } as CSSProperties}>
    <div className="calendar-timeline__header">
      <span aria-hidden="true" />
      {days.map(day => <button type="button" key={dateKey(day)} className={sameDay(day, selected) ? 'selected' : ''} aria-label={`Select ${dayTitle(day)}`} aria-pressed={sameDay(day, selected)} onClick={() => { onSelect(day); }} onDoubleClick={mouseEvent => { if (canWrite) onOpen({ date: day }, mouseEvent.currentTarget); }}><span>{new Intl.DateTimeFormat('en-IE', { weekday: 'short' }).format(day)}</span><strong className={sameDay(day, new Date()) ? 'today' : ''}>{day.getDate()}</strong></button>)}
      <span className="calendar-all-day-label">All day</span>
      {days.map(day => <div className="calendar-all-day" key={`all-${dateKey(day)}`}>{(eventsByDay.get(dateKey(day)) ?? []).filter(event => event.allDay).map(event => {
        const source = sourceById.get(event.calendarId), continuation = calendarAllDayContinuation(event, day);
        return <button type="button" key={event.id} className={[continuation.startsBefore && 'starts-before', continuation.endsAfter && 'ends-after'].filter(Boolean).join(' ')} style={{ '--calendar-color': source?.color ?? 'var(--accent)' } as CSSProperties} onClick={clickEvent => { onOpen({ event, date: new Date(event.start) }, clickEvent.currentTarget); }} title={`${event.title} · ${source?.name ?? 'Calendar'}`}>{event.title}</button>;
      })}</div>)}
    </div>
    <div ref={scrollRef} className="calendar-timeline__scroll">
      <div className="calendar-timeline__body">
        <div className="calendar-time-rail" aria-hidden="true">{Array.from({ length: 24 }, (_, hour) => <span key={hour} style={{ top: `${String((hour / 24) * 100)}%` }}>{String(hour).padStart(2, '0')}:00</span>)}</div>
        {days.map(day => {
          const key = dateKey(day), chosenMinutes = slotMinutes[key] ?? 9 * 60;
          const chosenTime = `${String(Math.floor(chosenMinutes / 60)).padStart(2, '0')}:${String(chosenMinutes % 60).padStart(2, '0')}`;
          const openAt = (minutes: number, trigger: HTMLElement) => { onOpen({ date: new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.min(23, Math.floor(minutes / 60)), minutes % 60), timeSelected: true }, trigger); };
          return <div key={key} className={['calendar-time-day', sameDay(day, new Date()) && 'today'].filter(Boolean).join(' ')}>
          <button type="button" className="calendar-slot-control" disabled={!canWrite} data-slot-label={`Add at ${chosenTime}`}
            style={{ '--calendar-slot-top': `${String((chosenMinutes / 1440) * 100)}%` } as CSSProperties}
            aria-label={`Add event on ${dayTitle(day)} at ${chosenTime}. Use the up and down arrow keys to change the time.`}
            onKeyDown={keyboardEvent => {
              if (!['ArrowUp', 'ArrowDown'].includes(keyboardEvent.key)) return;
              keyboardEvent.preventDefault();
              const next = Math.min(23 * 60 + 30, Math.max(0, chosenMinutes + (keyboardEvent.key === 'ArrowDown' ? 30 : -30)));
              setSlotMinutes(current => ({ ...current, [key]: next }));
            }}
            onClick={mouseEvent => {
              if (mouseEvent.detail === 0) { openAt(chosenMinutes, mouseEvent.currentTarget); return; }
              const bounds = mouseEvent.currentTarget.getBoundingClientRect();
              const minutes = Math.min(23 * 60 + 30, Math.max(0, Math.round((((mouseEvent.clientY - bounds.top) / bounds.height) * 24 * 60) / 30) * 30));
              setSlotMinutes(current => ({ ...current, [key]: minutes }));
              openAt(minutes, mouseEvent.currentTarget);
            }} />
          {layoutTimedEvents(day, eventsByDay.get(key) ?? []).map(segment => {
          const source = sourceById.get(segment.event.calendarId);
          const style = {
            '--calendar-color': source?.color ?? 'var(--accent)',
            top: `${String(segment.top)}%`, height: `${String(segment.height)}%`,
            left: `calc(${String((segment.column / segment.columns) * 100)}% + 2px)`, width: `calc(${String(100 / segment.columns)}% - 4px)`,
          } as CSSProperties;
          return <button type="button" key={segment.event.id} className={['calendar-timed-event', segment.height <= (45 / 1440) * 100 && 'compact', segment.startsBefore && 'starts-before', segment.endsAfter && 'ends-after'].filter(Boolean).join(' ')} style={style} onClick={clickEvent => { onOpen({ event: segment.event, date: new Date(segment.event.start) }, clickEvent.currentTarget); }} title={`${eventTime(segment.event)} · ${segment.event.title}`}><time>{segment.startsBefore ? '↥ ' : ''}{eventTime(segment.event)}</time><strong>{segment.event.title}</strong>{view === 'day' && segment.event.location ? <small>{segment.event.location}</small> : null}</button>;
        })}</div>;
        })}
      </div>
    </div>
  </div>;
}

export function CalendarPage({ client: officeClient, profile, hash, onNavigate, onAddTodo, createClient = createCalendarClient }: CalendarPageProps) {
  const panelActive = usePanelActive();
  const owner = profile.organisationId;
  const client = useMemo(() => owner ? createClient(officeClient) : undefined, [createClient, officeClient, owner]);
  const [initialState] = useState<{ readonly view: CalendarView; readonly date: Date }>(() => {
    const route = parseCalendarRoute(hash);
    return { view: route?.view ?? 'week', date: route?.date ?? new Date() };
  });
  const [sources, setSources] = useState<readonly CalendarSource[]>([]);
  const [events, setEvents] = useState<readonly CalendarEvent[]>([]);
  const [visible, setVisible] = useState<ReadonlySet<string>>(new Set());
  const [view, setView] = useState<CalendarView>(initialState.view);
  const [month, setMonth] = useState(() => new Date(initialState.date.getFullYear(), initialState.date.getMonth(), 1));
  const [selected, setSelected] = useState(initialState.date);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [editor, setEditor] = useState<EditorState>();
  const [editorReturnFocus, setEditorReturnFocus] = useState<HTMLElement>();
  const sourcesChoiceMade = useRef(false);
  const agendaChoiceMade = useRef(false);
  const [sourcesOpen, setSourcesOpen] = useState(() => typeof window === 'undefined' || window.innerWidth < 768 || window.innerWidth >= 1_200);
  const [agendaOpen, setAgendaOpen] = useState(() => typeof window === 'undefined' || window.innerWidth < 768 || window.innerWidth >= 1_200);
  const eventsAbort = useRef<AbortController | undefined>(undefined);
  const sourcesInitialised = useRef(false);
  const sourcesRevoked = useRef(false);
  const automaticViewRequest = useRef('');
  useEffect(() => {
    const applyResponsivePanels = () => {
      if (!sourcesChoiceMade.current) setSourcesOpen(window.innerWidth < 768 || window.innerWidth >= 1_200);
      if (!agendaChoiceMade.current) setAgendaOpen(window.innerWidth < 768 || window.innerWidth >= 1_200);
    };
    window.addEventListener('resize', applyResponsivePanels);
    return () => { window.removeEventListener('resize', applyResponsivePanels); };
  }, []);
  const clearRevokedAccess = useCallback((reason: unknown) => {
    if (!(reason instanceof OfficeRequestError)
      || !([401, 403].includes(reason.status) || reason.code === 'organisation_changed')) return;
    sourcesInitialised.current = false;
    sourcesRevoked.current = true;
    eventsAbort.current?.abort();
    setLoading(false); setEvents([]); setSources([]); setVisible(new Set()); setEditor(undefined);
  }, []);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { start: rangeStart, end: rangeEnd } = visibleRange(view, month, selected);
  // Selecting another day inside the loaded month/week changes the agenda,
  // not the queried interval. Keep the request identity tied to that interval.
  const range = useMemo(() => ({ start: rangeStart, end: rangeEnd }), [rangeStart, rangeEnd]);
  const initialRange = useRef(range);

  useEffect(() => {
    const id = calendarEventId(hash);
    if (!client || !id) return undefined;
    const abort = new AbortController();
    client.event(id, abort.signal).then(event => {
      if (abort.signal.aborted) return;
      const date = new Date(event.start);
      setSelected(date); setMonth(new Date(date.getFullYear(), date.getMonth(), 1)); setView('day');
      setError(''); setEditor({ event, date });
    }).catch((reason: unknown) => { if (!abort.signal.aborted) { clearRevokedAccess(reason); setError(reason instanceof Error ? reason.message : 'The event is unavailable.'); } });
    return () => { abort.abort(); };
  }, [client, hash, clearRevokedAccess]);

  useEffect(() => {
    const route = parseCalendarRoute(hash);
    const nextDate = route?.date ?? (hash === '#calendar' ? new Date() : undefined);
    if (!nextDate) return undefined;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const nextView = route?.view ?? 'week';
      setView(nextView);
      setSelected(current => sameDay(current, nextDate) ? current : nextDate);
      setMonth(current => current.getFullYear() === nextDate.getFullYear() && current.getMonth() === nextDate.getMonth()
        ? current : new Date(nextDate.getFullYear(), nextDate.getMonth(), 1));
    });
    return () => { active = false; };
  }, [hash]);

  useEffect(() => {
    if (!client) return;
    sourcesInitialised.current = false;
    const abort = new AbortController();
    const visibleRange = initialRange.current;
    Promise.resolve().then(() => {
      if (!abort.signal.aborted) { setLoading(true); setError(''); }
      return client.initial(calendarFetchRange(visibleRange), abort.signal);
    })
      .then(value => { if (!abort.signal.aborted) {
        sourcesInitialised.current = true; sourcesRevoked.current = false;
        setSources(value.sources); setVisible(new Set(value.sources.map(source => source.id)));
        setEvents(calendarEventsInRange(value.events, visibleRange));
        automaticViewRequest.current = calendarViewRequestKey(visibleRange, value.sources.map(source => source.id));
      } })
      .catch((reason: unknown) => { if (!abort.signal.aborted) { clearRevokedAccess(reason); setError(reason instanceof Error ? reason.message : 'Calendars could not load.'); } })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => { abort.abort(); eventsAbort.current?.abort(); };
  }, [clearRevokedAccess, client]);

  const refresh = useCallback(async () => {
    if (!client) return;
    eventsAbort.current?.abort();
    const abort = new AbortController();
    eventsAbort.current = abort;
    setLoading(true); setError('');
    try {
      if (!sourcesInitialised.current || sourcesRevoked.current) {
        const initial = await client.initial(calendarFetchRange(range), abort.signal);
        if (!abort.signal.aborted) {
          sourcesInitialised.current = true;
          sourcesRevoked.current = false;
          setSources(initial.sources); setVisible(new Set(initial.sources.map(source => source.id)));
          setEvents(calendarEventsInRange(initial.events, range));
          automaticViewRequest.current = calendarViewRequestKey(range, initial.sources.map(source => source.id));
        }
        return;
      }
      const nextEvents = await client.events({ ...calendarFetchRange(range), calendars: [...visible] }, abort.signal);
      if (!abort.signal.aborted) setEvents(calendarEventsInRange(nextEvents, range));
    }
    catch (reason) { if (!abort.signal.aborted) { clearRevokedAccess(reason); setError(reason instanceof Error ? reason.message : 'Events could not load.'); } }
    finally { if (!abort.signal.aborted) setLoading(false); }
  }, [clearRevokedAccess, client, range, visible]);
  useEffect(() => {
    if (!client || !sourcesInitialised.current) return;
    const requestKey = calendarViewRequestKey(range, visible);
    if (automaticViewRequest.current === requestKey) return;
    automaticViewRequest.current = requestKey;
    refresh().catch(() => undefined);
  }, [client, range, refresh, visible]);
  useEffect(() => {
    if (!panelActive) return;
    const onFocus = () => { if (!document.hidden) refresh().catch(() => undefined); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [panelActive, refresh]);
  const previouslyActive = useRef(panelActive);
  useEffect(() => {
    const activated = panelActive && !previouslyActive.current;
    previouslyActive.current = panelActive;
    if (activated && (sources.length > 0 || sourcesRevoked.current)) refresh().catch(() => undefined);
  }, [panelActive, refresh, sources.length]);

  const days = useMemo(() => monthDays(month), [month]);
  const sourceById = useMemo(() => new Map(sources.map(source => [source.id, source])), [sources]);
  const writableSources = useMemo(() => sources.filter(source => !source.readOnly), [sources]);
  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const item of events) {
      const { first: cursor, last } = calendarEventDayBounds(item);
      for (let offset = 0; offset < 43; offset += 1) {
        if (cursor > last) break;
        const key = dateKey(cursor);
        map.set(key, [...(map.get(key) ?? []), item]);
        cursor.setDate(cursor.getDate() + 1);
      }
    }
    return map;
  }, [events]);
  const selectedEvents = (eventsByDay.get(dateKey(selected)) ?? []).toSorted((a, b) => a.start.localeCompare(b.start));
  const periodTitle = view === 'month' ? monthTitle(month) : view === 'week' ? weekTitle(selected) : dayTitle(selected);
  const periodName = view === 'month' ? 'month' : view;
  const navigateCalendar = (nextView: CalendarView, date: Date) => {
    setView(nextView);
    setSelected(date);
    setMonth(current => current.getFullYear() === date.getFullYear() && current.getMonth() === date.getMonth()
      ? current : new Date(date.getFullYear(), date.getMonth(), 1));
    onNavigate(calendarRouteHash(nextView, date));
  };
  const setDate = (date: Date) => { navigateCalendar(view, date); };
  const move = (delta: number) => {
    if (view === 'month') {
      navigateCalendar(view, new Date(month.getFullYear(), month.getMonth() + delta, 1));
      return;
    }
    navigateCalendar(view, addDays(selected, delta * (view === 'week' ? 7 : 1)));
  };
  const today = () => { navigateCalendar(view, new Date()); };
  const changeView = (next: CalendarView) => { navigateCalendar(next, selected); };
  const toggleSource = (id: string) => { setVisible(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; }); };
  const openEditor = (state: EditorState, trigger?: HTMLElement) => {
    setEditorReturnFocus(trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined));
    setError('');
    setEditor(state);
  };
  const closeEditor = () => {
    const returnTarget = editorReturnFocus;
    setEditor(undefined);
    if (calendarEventId(hash)) onNavigate(calendarRouteHash('day', selected));
    window.requestAnimationFrame(() => { if (returnTarget?.isConnected) returnTarget.focus(); });
  };
  const save = async (fields: CalendarEventFields) => {
    if (!client || !editor || sourceById.get(editor.event?.calendarId ?? fields.calendarId)?.readOnly) return;
    setBusy(true); setError('');
    try { if (editor.event) await client.update(editor.event.id, editor.event.revision, fields); else await client.create(fields); closeEditor(); await refresh(); }
    catch (reason) { clearRevokedAccess(reason); setError(reason instanceof Error ? reason.message : 'The event could not be saved.'); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!client || !editor?.event || sourceById.get(editor.event.calendarId)?.readOnly) return;
    setBusy(true); setError('');
    try { await client.delete(editor.event.id, editor.event.revision); closeEditor(); await refresh(); }
    catch (reason) { clearRevokedAccess(reason); setError(reason instanceof Error ? reason.message : 'The event could not be deleted.'); }
    finally { setBusy(false); }
  };
  const editorReadOnly = editor?.event ? sourceById.get(editor.event.calendarId)?.readOnly === true : false;
  const canWrite = writableSources.length > 0;

  return <section className="calendar-page" aria-label="Calendar" aria-busy={owner ? loading : false}>
    <div className="calendar-toolbar">
      <div className="calendar-toolbar__period"><GhostIconButton icon="left" label={`Previous ${periodName}`} onClick={() => { move(-1); }} /><button type="button" className="calendar-button ghost" onClick={today}>Today</button><GhostIconButton icon="right" label={`Next ${periodName}`} onClick={() => { move(1); }} /><h2>{periodTitle}</h2></div>
      <div className="calendar-toolbar__actions"><button type="button" className="calendar-button ghost calendar-panel-toggle" aria-expanded={sourcesOpen} aria-controls="calendar-sources" onClick={() => { sourcesChoiceMade.current = true; setSourcesOpen(value => !value); }}><svg aria-hidden="true" viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 3v4M16 3v4M4 10h16"/></svg><span>Calendars</span></button><div className="calendar-view-switcher" role="group" aria-label="Calendar view">{(['month', 'week', 'day'] as const).map(option => <button type="button" key={option} aria-pressed={view === option} onClick={() => { changeView(option); }}>{option[0]?.toUpperCase()}{option.slice(1)}</button>)}</div><button type="button" className="calendar-button ghost calendar-panel-toggle" aria-expanded={agendaOpen} aria-controls="calendar-agenda" onClick={() => { agendaChoiceMade.current = true; setAgendaOpen(value => !value); }}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg><span>Day details</span></button><GhostIconButton icon="refresh" label="Refresh events" onClick={() => { refresh().catch(() => undefined); }} disabled={loading || !client} /></div>
    </div>
    {!owner || error ? <p className="calendar-alert" role="alert">{owner ? error : 'Choose an organisation to open the calendar.'}</p> : null}
    <div className={`calendar-layout calendar-layout--${view}${sourcesOpen ? ' sources-open' : ''}${agendaOpen ? ' agenda-open' : ''}`}>
      <aside id="calendar-sources" className="calendar-sources" aria-label="Calendars" hidden={!sourcesOpen}><h2>Calendars</h2>{sources.map(source => <label key={source.id}><input type="checkbox" checked={visible.has(source.id)} onChange={() => { toggleSource(source.id); }} /><span className="calendar-source-dot" style={{ '--calendar-color': source.color } as CSSProperties} /><span><strong><span>{source.name}</span></strong><small>{source.provider === 'google' ? 'Google' : 'Outlook'} · {source.account}</small></span></label>)}<p>Connections are mocked for now.</p></aside>
      {view === 'month' ? <div className="calendar-month" aria-label="Month view">
        <div className="calendar-weekdays" aria-hidden="true">{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => <span key={day}>{day}</span>)}</div>
        <div className="calendar-grid">{days.map(day => {
          const dayEvents = eventsByDay.get(dateKey(day)) ?? [];
          return <button type="button" key={dateKey(day)} className={['calendar-day', day.getMonth() !== month.getMonth() && 'outside', sameDay(day, new Date()) && 'today', sameDay(day, selected) && 'selected'].filter(Boolean).join(' ')} aria-label={`${dayTitle(day)}, ${String(dayEvents.length)} events`} aria-pressed={sameDay(day, selected)} onClick={() => { setDate(day); }} onDoubleClick={mouseEvent => { if (canWrite) { setDate(day); openEditor({ date: day }, mouseEvent.currentTarget); } }}><time dateTime={dateKey(day)}>{day.getDate()}</time><span className="calendar-day__events">{dayEvents.slice(0, 2).map(item => <span key={item.id} style={{ '--calendar-color': sourceById.get(item.calendarId)?.color ?? 'var(--accent)' } as CSSProperties}>{eventTime(item)} {item.title}</span>)}{dayEvents.length > 2 ? <small>+{String(dayEvents.length - 2)} more</small> : null}</span></button>;
        })}</div>
      </div> : <TimelineView view={view} selected={selected} eventsByDay={eventsByDay} sourceById={sourceById} canWrite={canWrite} onSelect={setDate} onOpen={openEditor} />}
      <aside id="calendar-agenda" className="calendar-agenda" aria-labelledby="calendar-agenda-title" hidden={!agendaOpen}><div className="calendar-agenda__header"><div><p>Selected day</p><h2 id="calendar-agenda-title">{dayTitle(selected)}</h2></div><button type="button" className="calendar-button ghost" disabled={!canWrite} onClick={clickEvent => { openEditor({ date: selected }, clickEvent.currentTarget); }}>Add an event</button></div>{loading && selectedEvents.length === 0 ? <p role="status">Loading events…</p> : selectedEvents.length === 0 ? <div className="calendar-agenda__empty"><p>Nothing planned for this day.</p></div> : <ol>{selectedEvents.map(item => { const source = sourceById.get(item.calendarId); return <li key={item.id}><button type="button" onClick={clickEvent => { openEditor({ event: item, date: new Date(item.start) }, clickEvent.currentTarget); }}><span className="calendar-agenda__time">{eventTime(item)}</span><strong>{item.title}</strong>{item.location ? <small>{item.location}</small> : null}<span className="calendar-agenda__source" style={{ '--calendar-color': source?.color ?? 'var(--accent)' } as CSSProperties}>{source?.name}{source?.readOnly ? ' · Read only' : ''}</span></button></li>; })}</ol>}</aside>
    </div>
    {editor ? <EventEditor state={editor} sources={editorReadOnly ? sources.filter(source => source.id === editor.event?.calendarId) : writableSources} timeZone={timeZone} busy={busy} readOnly={editorReadOnly} requestError={error} onClose={() => { if (!busy) closeEditor(); }} onSave={save} onDelete={editor.event && !editorReadOnly ? remove : undefined} {...onAddTodo ? { onAddTodo } : {}} /> : null}
  </section>;
}
