import type {
  AppCalendarEvent,
  AppCalendarSummary,
  CalendarSourceStatus,
  Me,
} from "@rakazo/contracts";
import { CALENDAR_EVENTS_MAX_CALENDARS } from "@rakazo/contracts";
import type { DayKey } from "@rakazo/core";
import {
  calendarEventKey,
  localTimezone,
  placeCalendarEvents,
  validTimezoneOrUtc,
} from "@rakazo/core";
import { keepPreviousData, skipToken, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { followStream } from "../../lib/query/follow-stream";
import { useQueryUserId, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import type { VisibilityChoices } from "./calendar-prefs";
import {
  calendarKey,
  readVisibility,
  visibilityStorageKey,
  writeVisibility,
} from "./calendar-prefs";

export type CalendarEntry = AppCalendarSummary & { key: string };

export type CalendarSourceView =
  | { source: "own"; key: string; calendars: CalendarEntry[] }
  | {
      source: "connector";
      key: string;
      connectorId: string;
      name: string;
      status: CalendarSourceStatus;
      truncated: boolean;
      calendars: CalendarEntry[];
    };

/** The account's zone, or this browser's while the account has none. */
export function displayZone(me: Pick<Me, "timezone">): string {
  return me.timezone ? validTimezoneOrUtc(me.timezone) : localTimezone();
}

function useVisibility(storageKey: string | null) {
  const read = (key: string | null): VisibilityChoices => (key ? readVisibility(key) : {});
  const [state, setState] = useState(() => ({ storageKey, choices: read(storageKey) }));
  let current = state;
  if (state.storageKey !== storageKey) {
    current = { storageKey, choices: read(storageKey) };
    setState(current);
  }
  const choose = (key: string, visible: boolean) => {
    if (!storageKey) return;
    const choices = { ...current.choices, [key]: visible };
    writeVisibility(storageKey, choices);
    setState({ storageKey, choices });
  };
  return [current.choices, choose] as const;
}

/**
 * The calendars and events the page shows for one range. Connected calendars change outside
 * the app with nothing to signal it, so both reads also run again when the window regains focus.
 */
export function useCalendarData({
  me,
  zone,
  from,
  to,
}: {
  me: Me | undefined;
  zone: string | null;
  from: DayKey;
  to: DayKey;
}) {
  const queries = useSpaceQueries();
  const userId = useQueryUserId();

  // The shell, which follows the app's stream elsewhere, is not on screen here.
  const subscribe = queries.notifications.subscribe.call;
  useEffect(
    () =>
      followStream(
        (signal) => subscribe(undefined, { signal }),
        (frame) => {
          if (frame.type === "calendar") void spaceChanged("calendar");
        },
      ),
    [subscribe],
  );

  const sourcesQuery = useQuery({
    ...queries.calendar.sources.queryOptions({ input: {} }),
    refetchOnWindowFocus: true,
  });
  const sources = sourcesQuery.data?.sources;
  const [choices, choose] = useVisibility(me ? visibilityStorageKey(userId, me.spaceId) : null);
  const entries = (sources ?? []).flatMap((source) =>
    source.calendars.map((calendar) => ({ ...calendar, key: calendarKey(calendar.ref) })),
  );
  const isVisible = (entry: CalendarEntry) => choices[entry.key] ?? entry.defaultVisible;
  const shown = entries.filter(isVisible).slice(0, CALENDAR_EVENTS_MAX_CALENDARS);
  const shownKeys = shown.map((entry) => entry.key).join("\n");

  const eventsQuery = useQuery({
    ...queries.calendar.events.queryOptions({
      input:
        zone && sources && shown.length > 0
          ? { from, to, timeZone: zone, calendars: shown.map((entry) => entry.ref) }
          : skipToken,
    }),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: true,
  });
  const read = shown.length > 0 ? eventsQuery.data : undefined;

  // A calendar just hidden leaves the screen at once, before the next read answers.
  const events = useMemo(() => {
    const keys = new Set(shownKeys.split("\n"));
    return (read?.events ?? []).filter((event) => keys.has(calendarKey(event.ref.calendar)));
  }, [read, shownKeys]);
  const placed = useMemo(
    () => (zone ? placeCalendarEvents<AppCalendarEvent>(events, zone, calendarEventKey) : []),
    [events, zone],
  );

  const readSources = new Map((read?.sources ?? []).map((source) => [source.connectorId, source]));
  const views: CalendarSourceView[] = (sources ?? []).map((source) => {
    if (source.source === "own") {
      return {
        source: "own",
        key: "own",
        calendars: source.calendars.map((calendar) => ({
          ...calendar,
          key: calendarKey(calendar.ref),
        })),
      };
    }
    // The events read is the newer word on the source and on which calendars take writes.
    const fresh = readSources.get(source.connectorId);
    const writable = new Map(fresh?.calendars.map((entry) => [entry.calendarId, entry.writable]));
    return {
      source: "connector",
      key: source.connectorId,
      connectorId: source.connectorId,
      name: source.name,
      status: fresh?.status ?? source.status,
      truncated: fresh?.truncated ?? false,
      calendars: source.calendars.map((calendar) => ({
        ...calendar,
        key: calendarKey(calendar.ref),
        writable:
          calendar.ref.source === "connector"
            ? (writable.get(calendar.ref.calendarId) ?? calendar.writable)
            : calendar.writable,
      })),
    };
  });

  return {
    sources: views,
    sourcesError: sourcesQuery.error,
    eventsError: eventsQuery.error,
    loading: sourcesQuery.isPending || (shown.length > 0 && eventsQuery.isPending),
    placed,
    isVisible,
    choose,
  };
}
