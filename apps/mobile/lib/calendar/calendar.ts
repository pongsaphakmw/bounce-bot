import { ph, t } from "@lingui/core/macro";
import type {
  AppCalendarEvent,
  AppCalendarSource,
  CalendarEventsOutput,
  CalendarSourceStatus,
} from "@rakazo/contracts";
import type { AgendaItem, DayKey } from "@rakazo/core";
import { addDays, calendarEventKey, validTimezoneOrUtc } from "@rakazo/core";
import { mcpServerStatusLabel } from "@rakazo/i18n/plugin-catalog";

/** Days one read covers. The server answers at most 42, so a longer agenda reads window by window. */
export const AGENDA_WINDOW_DAYS = 31;

/** The days a read covers, from `from` up to but not including `to`. */
export function agendaRange(from: DayKey): { from: DayKey; to: DayKey } {
  return { from, to: addDays(from, AGENDA_WINDOW_DAYS) };
}

/** The zone days and times are shown in: the account's, else the device's. */
export function agendaZone(accountZone: string | null | undefined, deviceZone: string | undefined) {
  return validTimezoneOrUtc(accountZone || deviceZone || "UTC");
}

/**
 * The events of every window read so far. An event that spans two windows comes back from both,
 * so each is kept once.
 */
export function mergeAgendaEvents(pages: readonly CalendarEventsOutput[]): AppCalendarEvent[] {
  const byKey = new Map<string, AppCalendarEvent>();
  for (const page of pages) {
    for (const event of page.events) {
      const key = calendarEventKey(event);
      if (!byKey.has(key)) byKey.set(key, event);
    }
  }
  return [...byKey.values()];
}

export type SourceNotice = {
  connectorId: string;
  name: string;
  status: "needs_sign_in" | "not_working";
};

const BROKEN: readonly CalendarSourceStatus[] = ["needs_sign_in", "not_working"];

function isBroken(status: CalendarSourceStatus | undefined): status is SourceNotice["status"] {
  return status !== undefined && BROKEN.includes(status);
}

/**
 * The connected calendars that cannot be read right now, one entry each. What the events reads
 * found wins over the list of sources, as it is the newer answer; the list names them.
 */
export function sourceNotices(
  sources: readonly AppCalendarSource[] | undefined,
  pages: readonly CalendarEventsOutput[],
): SourceNotice[] {
  const statuses = new Map<string, CalendarSourceStatus>();
  const names = new Map<string, string>();
  for (const source of sources ?? []) {
    if (source.source !== "connector") continue;
    names.set(source.connectorId, source.name);
    statuses.set(source.connectorId, source.status);
  }
  const read = new Map<string, CalendarSourceStatus>();
  for (const page of pages) {
    for (const { connectorId, status } of page.sources) {
      if (!isBroken(read.get(connectorId))) read.set(connectorId, status);
    }
  }
  for (const [connectorId, status] of read) statuses.set(connectorId, status);
  const notices: SourceNotice[] = [];
  for (const [connectorId, status] of statuses) {
    if (isBroken(status))
      notices.push({ connectorId, name: names.get(connectorId) || t`Calendar`, status });
  }
  return notices;
}

export function sourceNoticeLabel(status: SourceNotice["status"]): string {
  return mcpServerStatusLabel(status);
}

/** Whether any window left out events it had more of. */
export function agendaTruncated(pages: readonly CalendarEventsOutput[]): boolean {
  return pages.some((page) => page.sources.some((source) => source.truncated));
}

/** A day's header: its weekday and date, with "Today" and "Tomorrow" for those two. */
export function agendaDayLabel(day: DayKey, today: DayKey, locale: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  // A day key is a calendar date, not an instant: formatting it in UTC keeps it on that date.
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      ...(day.slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }),
      ...options,
    }).format(date);
  if (day === today) return t`Today, ${ph({ date: format({}) })}`;
  if (day === addDays(today, 1)) return t`Tomorrow, ${ph({ date: format({}) })}`;
  return format({ weekday: "long" });
}

/**
 * When an event happens on one day, in the display zone. A multi-day event reads "From" on its
 * first day, "All day" in between and "Until" on its last.
 */
export function agendaTimeLabel(
  { event, continuesBefore, continuesAfter }: AgendaItem<AppCalendarEvent>,
  zone: string,
  locale: string,
): string {
  const { timing } = event;
  if (timing.allDay || (continuesBefore && continuesAfter)) return t`All day`;
  const clock = new Intl.DateTimeFormat(locale, { timeStyle: "short", timeZone: zone });
  const start = clock.format(Date.parse(timing.start));
  const end = clock.format(Date.parse(timing.end));
  if (continuesBefore) return t`Until ${ph({ time: end })}`;
  if (continuesAfter) return t`From ${ph({ time: start })}`;
  return start === end ? start : `${start} – ${end}`;
}

/** What a row shows: the title, then the time, the place and, for a connected calendar, its name. */
export function agendaRowText(
  item: AgendaItem<AppCalendarEvent>,
  zone: string,
  locale: string,
  sourceNames: ReadonlyMap<string, string>,
): { title: string; detail: string } {
  const { event } = item;
  const { calendar } = event.ref;
  return {
    title: event.title.trim() || t`No title`,
    detail: [
      agendaTimeLabel(item, zone, locale),
      event.location?.trim(),
      calendar.source === "connector" ? sourceNames.get(calendar.connectorId) : undefined,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

/** The shown and announced copy for a failed read. `detail` is the translated reason. */
export function calendarLoadFailure(detail: string): string {
  return t`Could not load the calendar. ${detail}`;
}
