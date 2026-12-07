import type { AppCalendarRef } from "@rakazo/contracts";
import {
  createStoredPreference,
  readStoredString,
  writeStoredString,
} from "../../lib/preferences/stored-preference";

export type CalendarView = "month" | "week";

/** The view this browser opened last. */
export const calendarViewPreference = createStoredPreference<CalendarView>({
  key: "rakazo:calendar-view",
  parse: (raw) => (raw === "week" ? "week" : "month"),
  serialize: (view) => (view === "week" ? "week" : null),
});

/** One calendar across sources, for visibility choices and lookups. */
export function calendarKey(ref: AppCalendarRef): string {
  return ref.source === "own" ? "own" : JSON.stringify([ref.connectorId, ref.calendarId]);
}

/** Calendars the user showed or hid by hand; the rest follow their `defaultVisible`. */
export type VisibilityChoices = Readonly<Record<string, boolean>>;

export function visibilityStorageKey(userId: string | null, spaceId: string): string {
  return `rakazo:calendar-visible:${userId ?? ""}:${spaceId}`;
}

export function readVisibility(key: string): VisibilityChoices {
  const raw = readStoredString(key);
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, boolean] => {
      return typeof entry[1] === "boolean";
    }),
  );
}

export function writeVisibility(key: string, choices: VisibilityChoices): void {
  writeStoredString(key, Object.keys(choices).length ? JSON.stringify(choices) : null);
}

type WeekInfo = { firstDay?: number };

/** The first day of the week where `locale` is read, 0 (Sunday) to 6; Sunday when unknown. */
export function weekStartFor(locale: string): number {
  let info: WeekInfo | undefined;
  try {
    const intl = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => WeekInfo;
      weekInfo?: WeekInfo;
    };
    info = intl.getWeekInfo?.() ?? intl.weekInfo;
  } catch (error) {
    if (error instanceof RangeError) return 0;
    throw error;
  }
  // Intl numbers the days 1 (Monday) to 7 (Sunday).
  return typeof info?.firstDay === "number" ? info.firstDay % 7 : 0;
}
