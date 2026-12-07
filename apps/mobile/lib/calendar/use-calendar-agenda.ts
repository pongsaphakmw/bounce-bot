import { useNow } from "@rakazo/chat-ui/hooks";
import type { CalendarEventsOutput } from "@rakazo/contracts";
import {
  addDays,
  agendaGroups,
  calendarEventKey,
  dayKeyOf,
  placeCalendarEvents,
} from "@rakazo/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useFocusEffect, useIsFocused } from "expo-router";
import { useCallback, useMemo } from "react";
import { useSpaceChanges } from "../api/roster-signals";
import { accountRpcQuery, queryClient, rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";
import { deviceTimeZone } from "../routines/routine";
import {
  AGENDA_WINDOW_DAYS,
  agendaRange,
  agendaTruncated,
  agendaZone,
  mergeAgendaEvents,
  sourceNotices,
} from "./calendar";

// The clock only decides which day is today, so a minute is as fine as it needs to be.
const CLOCK_MS = 60_000;

/**
 * The agenda the Calendar screen shows: events from today on, one window of days at a time, and
 * the connected calendars behind them. Read on focus, when the app returns to the foreground and
 * whenever the Calendar changes. Nothing is read until the account's time zone is known, so the
 * days are never asked for in one zone and then read again in another.
 */
export function useCalendarAgenda() {
  const me = useScreenQuery(accountRpcQuery("me"));
  const zone = agendaZone(me.data?.timezone, deviceTimeZone());
  const ready = Boolean(me.data) || me.isError;
  const today = dayKeyOf(useNow(CLOCK_MS), zone);
  const sources = useScreenQuery(rpcQuery("calendar/sources", {}));
  const events = useInfiniteQuery(
    {
      queryKey: [
        ...rpcQuery("calendar/events", { ...agendaRange(today), timeZone: zone }).queryKey,
        "agenda",
      ],
      queryFn: (context) =>
        rpcQuery("calendar/events", { ...agendaRange(context.pageParam), timeZone: zone }).queryFn(
          context as never,
        ) as Promise<CalendarEventsOutput>,
      initialPageParam: today,
      getNextPageParam: (_page, _pages, lastParam) => agendaRange(lastParam).to,
      enabled: ready,
    },
    queryClient,
  );
  const { refetch } = events;
  const { refetch: refetchSources } = sources;
  useFocusEffect(
    useCallback(() => {
      if (ready) void refetch({ cancelRefetch: false });
    }, [ready, refetch]),
  );
  // A read already in flight is joined. Returning to the foreground also reads again here.
  useSpaceChanges(
    "calendar",
    () => {
      void refetch({ cancelRefetch: false });
      void refetchSources({ cancelRefetch: false });
    },
    useIsFocused() && ready,
  );

  const pages = events.data?.pages;
  const placed = useMemo(
    () => pages && placeCalendarEvents(mergeAgendaEvents(pages), zone, calendarEventKey),
    [pages, zone],
  );
  const groups = useMemo(
    () =>
      placed &&
      pages &&
      agendaGroups(placed, today, addDays(today, AGENDA_WINDOW_DAYS * pages.length)),
    [placed, pages, today],
  );
  const sourceList = sources.data?.sources;
  const sourceNames = useMemo(
    () =>
      new Map(
        (sourceList ?? []).flatMap((source) =>
          source.source === "connector" ? [[source.connectorId, source.name] as const] : [],
        ),
      ),
    [sourceList],
  );
  return {
    groups,
    today,
    zone,
    sourceNames,
    notices: sourceNotices(sourceList, pages ?? []),
    truncated: agendaTruncated(pages ?? []),
    error: events.error,
    isFetching: events.isFetching,
    loadingMore: events.isFetchingNextPage,
    loadMore: () => void events.fetchNextPage(),
    /** A pull to refresh: the events and the connected calendars, read once more. */
    refresh: async () => {
      await Promise.all([events.refetch(), sources.refetch()]);
    },
    /** After a failed first read: the same reads, without cancelling one already under way. */
    retry: () => {
      if (me.isError) void me.refetch({ cancelRefetch: false });
      void events.refetch({ cancelRefetch: false });
      void sources.refetch({ cancelRefetch: false });
    },
  };
}
