import { Trans, useLingui } from "@lingui/react/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import type { AppCalendarEvent } from "@rakazo/contracts";
import type { DayKey } from "@rakazo/core";
import { addDays, addMonths, dayKeyOf, localTimezone, monthGrid, weekRange } from "@rakazo/core";
import {
  Button,
  buttonVariants,
  OptionSelect,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Spinner,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, ListChecks, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";
import { DeleteEventDialog } from "./calendar-delete-dialog";
import type { EventForm } from "./calendar-draft";
import { newEventForm } from "./calendar-draft";
import type { CalendarEventsContext } from "./calendar-event";
import { CalendarEvents } from "./calendar-event";
import { EventDialog } from "./calendar-event-dialog";
import { minutesIntoDay, monthTitle, weekTitle } from "./calendar-format";
import { MonthView } from "./calendar-month";
import type { CalendarView } from "./calendar-prefs";
import { calendarKey, calendarViewPreference, weekStartFor } from "./calendar-prefs";
import { CalendarList, SourceBanners } from "./calendar-sources";
import { WeekView } from "./calendar-week";
import type { CalendarEntry } from "./use-calendar-data";
import { displayZone, useCalendarData } from "./use-calendar-data";

type Opened =
  | { kind: "new"; form: EventForm }
  | { kind: "edit" | "delete"; event: AppCalendarEvent; returnFocus: HTMLElement | null };

export function CalendarPage() {
  const { t, i18n } = useLingui();
  const locale = i18n.locale || "en";
  // From md up the rail holds the window controls and the way back to chats.
  const rail = useAppRail();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const me = useQuery(queries.me.queryOptions()).data;
  const zone = me ? displayZone(me) : null;
  const now = useNow(60_000);
  const today = dayKeyOf(now, zone ?? localTimezone());
  const view = calendarViewPreference.use();
  // Unset follows today. A stepped month keeps its first day, as addMonths clamps the day.
  const [anchor, setAnchor] = useState<DayKey | null>(null);
  const shown = anchor ?? today;
  const weekStart = weekStartFor(locale);
  const month = monthGrid(shown, weekStart);
  const week = weekRange(shown, weekStart);
  const range = view === "month" ? month : week;
  const data = useCalendarData({ me, zone, from: range.from, to: range.to });
  const [opened, setOpened] = useState<(Opened & { id: number }) | null>(null);
  const opens = useRef(0);
  const open = (next: Opened) => {
    opens.current += 1;
    setOpened({ ...next, id: opens.current });
  };

  const entries = data.sources.flatMap((source) => source.calendars);
  const sourceNames = new Map(
    data.sources.flatMap((source) =>
      source.source === "connector"
        ? source.calendars.map((calendar) => [calendar.key, source.name] as const)
        : [],
    ),
  );
  const calendarLabel = (entry: CalendarEntry) =>
    entry.ref.source === "own" ? t`My calendar` : entry.name || sourceNames.get(entry.key) || "";
  const calendarOf = (event: AppCalendarEvent) =>
    entries.find((entry) => entry.key === calendarKey(event.ref.calendar));
  const events: CalendarEventsContext | null = zone
    ? {
        locale,
        zone,
        calendarName: (event) => {
          const entry = entries.length > 1 ? calendarOf(event) : undefined;
          return entry ? calendarLabel(entry) : null;
        },
        onEdit: (event, trigger) => open({ kind: "edit", event, returnFocus: trigger }),
        onDelete: (event, trigger) => open({ kind: "delete", event, returnFocus: trigger }),
      }
    : null;

  const step = (direction: 1 | -1) =>
    setAnchor(
      view === "month"
        ? addMonths(`${shown.slice(0, 7)}-01`, direction)
        : addDays(shown, 7 * direction),
    );
  const changeView = (next: CalendarView) => {
    calendarViewPreference.set(next);
    // A week opened from this month starts on today rather than the month's first day.
    if (next === "week" && anchor?.slice(0, 7) === today.slice(0, 7)) setAnchor(null);
  };
  const openDay = (day: DayKey) => {
    setAnchor(day);
    calendarViewPreference.set("week");
  };
  const startEvent = (day: DayKey, start: { allDay: true } | { minute: number }) =>
    open({ kind: "new", form: newEventForm(day, start) });
  const startNewEvent = () => {
    const day =
      today >= range.from && today < range.to
        ? today
        : view === "month"
          ? `${shown.slice(0, 7)}-01`
          : range.from;
    const nextHour = Math.min(Math.ceil(minutesIntoDay(now, zone ?? localTimezone()) / 60), 23);
    startEvent(day, { minute: (day === today ? nextHour : 9) * 60 });
  };
  const openIntegrations = () => void navigate("/app?integrations");

  const previous = view === "month" ? t`Previous month` : t`Previous week`;
  const next = view === "month" ? t`Next month` : t`Next week`;
  const loadFailed = data.sourcesError ?? data.eventsError;
  const list = (
    <CalendarList
      sources={data.sources}
      calendarLabel={calendarLabel}
      isVisible={data.isVisible}
      choose={data.choose}
      onConnect={openIntegrations}
    />
  );

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header className="app-drag flex flex-wrap items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        {desktopBridge() ? <WindowChrome className={rail ? "md:hidden" : undefined} /> : null}
        <div className="flex min-w-fit flex-1 items-center gap-1">
          <IconTooltip label={t`Back`}>
            <Link
              to="/app/calendar"
              aria-label={t`Back`}
              className={buttonVariants({
                variant: "ghost",
                size: "icon",
                className: `app-no-drag text-muted-foreground ${rail ? "md:hidden" : ""}`,
              })}
            >
              <ChevronLeft />
            </Link>
          </IconTooltip>
          <Button variant="outline" className="app-no-drag me-1" onClick={() => setAnchor(null)}>
            <Trans>Today</Trans>
          </Button>
          <IconTooltip label={previous}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={previous}
              className="app-no-drag"
              onClick={() => step(-1)}
            >
              <ChevronLeft />
            </Button>
          </IconTooltip>
          <IconTooltip label={next}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={next}
              className="app-no-drag"
              onClick={() => step(1)}
            >
              <ChevronRight />
            </Button>
          </IconTooltip>
          <h1 className="ms-1 truncate font-medium" aria-live="polite">
            {view === "month" ? monthTitle(locale, shown) : weekTitle(locale, week.from, week.to)}
          </h1>
          {data.loading ? <Spinner className="ms-1" /> : null}
        </div>
        <Popover>
          <PopoverTrigger
            aria-label={t`Calendars`}
            render={<Button variant="ghost" size="icon" className="app-no-drag lg:hidden" />}
          >
            <ListChecks />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-64">
            {list}
          </PopoverContent>
        </Popover>
        <OptionSelect<CalendarView>
          aria-label={t`Calendar view`}
          className="app-no-drag w-auto"
          value={view}
          onValueChange={changeView}
          options={[
            { value: "month", label: t`Month` },
            { value: "week", label: t`Week` },
          ]}
        />
        <Button className="app-no-drag" onClick={startNewEvent} disabled={!zone}>
          <Plus />
          <Trans>New event</Trans>
        </Button>
      </header>
      <SourceBanners sources={data.sources} />
      {loadFailed ? (
        <p role="alert" className="border-b px-4 py-2 text-body text-destructive">
          {errorText(loadFailed)}
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-56 shrink-0 overflow-y-auto border-e p-3 lg:block">{list}</aside>
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {events ? (
            <CalendarEvents value={events}>
              {view === "month" ? (
                <MonthView
                  grid={month}
                  placed={data.placed}
                  today={today}
                  locale={locale}
                  zone={events.zone}
                  onOpenDay={openDay}
                  onCreate={(day) => startEvent(day, { allDay: true })}
                />
              ) : (
                <WeekView
                  week={week}
                  placed={data.placed}
                  today={today}
                  now={now}
                  locale={locale}
                  zone={events.zone}
                  onCreate={startEvent}
                />
              )}
            </CalendarEvents>
          ) : null}
        </main>
      </div>
      {opened?.kind === "delete" ? (
        <DeleteEventDialog
          key={opened.id}
          event={opened.event}
          removesSeries={calendarOf(opened.event)?.supports.removeSeries === true}
          returnFocus={opened.returnFocus}
          onClose={() => setOpened(null)}
        />
      ) : opened && zone ? (
        <EventDialog
          key={opened.id}
          target={
            opened.kind === "new"
              ? { kind: "new", form: opened.form }
              : { kind: "edit", event: opened.event }
          }
          calendars={entries}
          calendarLabel={calendarLabel}
          zone={zone}
          returnFocus={opened.kind === "edit" ? opened.returnFocus : null}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </div>
  );
}
