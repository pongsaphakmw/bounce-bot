import { useLingui } from "@lingui/react/macro";
import type { AppCalendarEvent } from "@rakazo/contracts";
import type { DayKey, MonthCell, MonthGrid, PlacedEvent } from "@rakazo/core";
import { calendarEventKey, timedEventsOn, weekLanes } from "@rakazo/core";
import { cn } from "@rakazo/ui-web";
import { EventChip, useEventTitle } from "./calendar-event";
import { dayLong, dayOfMonth, timeOfDay, weekdayShort } from "./calendar-format";

/** Event lines a day shows before the last one turns into "+N more". */
const DAY_LINES = 4;
const LANE_ROW = "1.375rem";

/** One row per lane; `repeat(0, …)` is invalid CSS, so the rows are listed. */
const laneRows = (count: number) => Array.from({ length: count }, () => LANE_ROW);

export function MonthView({
  grid,
  placed,
  today,
  locale,
  zone,
  onOpenDay,
  onCreate,
}: {
  grid: MonthGrid;
  placed: readonly PlacedEvent<AppCalendarEvent>[];
  today: DayKey;
  locale: string;
  zone: string;
  onOpenDay: (day: DayKey) => void;
  onCreate: (day: DayKey) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="calendar-month">
      <div className="grid grid-cols-7 border-b" aria-hidden="true">
        {(grid.weeks[0] ?? []).map(({ day }) => (
          <div key={day} className="px-2 py-1.5 text-label text-muted-foreground">
            {weekdayShort(locale, day)}
          </div>
        ))}
      </div>
      <div className="grid min-h-0 flex-1 auto-rows-fr">
        {grid.weeks.map((week) => (
          <MonthWeek
            key={week[0]?.day}
            week={week}
            placed={placed}
            today={today}
            locale={locale}
            zone={zone}
            onOpenDay={onOpenDay}
            onCreate={onCreate}
          />
        ))}
      </div>
    </div>
  );
}

function MonthWeek({
  week,
  placed,
  today,
  locale,
  zone,
  onOpenDay,
  onCreate,
}: {
  week: MonthCell[];
  placed: readonly PlacedEvent<AppCalendarEvent>[];
  today: DayKey;
  locale: string;
  zone: string;
  onOpenDay: (day: DayKey) => void;
  onCreate: (day: DayKey) => void;
}) {
  const { t } = useLingui();
  const title = useEventTitle();
  const first = week[0]?.day ?? today;
  const lanes = weekLanes(placed, first);
  // One line always stays for timed events or the count of what does not fit.
  const shownLanes = Math.min(lanes.laneCount, DAY_LINES - 1);
  const listRow = shownLanes + 2;
  return (
    <ul
      className="relative grid min-h-0 grid-cols-7 overflow-hidden border-b last:border-b-0"
      style={{ gridTemplateRows: ["auto", ...laneRows(shownLanes), "minmax(0, 1fr)"].join(" ") }}
    >
      {week.map(({ day, inMonth }, column) => {
        const timed = timedEventsOn(placed, day);
        const hiddenSegments = lanes.segments.filter(
          (segment) =>
            segment.lane >= shownLanes &&
            segment.startColumn <= column &&
            segment.endColumn >= column,
        ).length;
        const lines = DAY_LINES - shownLanes;
        const fits = hiddenSegments === 0 && timed.length <= lines;
        const shownTimed = fits ? timed : timed.slice(0, lines - 1);
        const more = hiddenSegments + timed.length - shownTimed.length;
        const isToday = day === today;
        return (
          <li key={day} className="contents">
            {/* Pressing a day's empty space starts an event on it; New event does the same from the keyboard. */}
            <div
              aria-hidden="true"
              data-testid={`calendar-day-${day}`}
              className={cn(column < 6 && "border-e", !inMonth && "bg-muted/40")}
              style={{ gridColumn: column + 1, gridRow: "1 / -1" }}
              onClick={() => onCreate(day)}
            />
            <div
              className="pointer-events-none relative flex px-1 pt-1"
              style={{ gridColumn: column + 1, gridRow: 1 }}
            >
              <button
                type="button"
                aria-label={dayLong(locale, day)}
                aria-current={isToday ? "date" : undefined}
                className={cn(
                  "pointer-events-auto grid min-w-6 cursor-pointer place-items-center rounded-full px-1 text-label outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50",
                  isToday
                    ? "bg-primary font-medium text-primary-foreground hover:bg-primary-hover"
                    : inMonth
                      ? "text-foreground"
                      : "text-muted-foreground",
                )}
                onClick={() => onOpenDay(day)}
              >
                {dayOfMonth(day)}
              </button>
            </div>
            {lanes.segments
              .filter((segment) => segment.lane < shownLanes && segment.startColumn === column)
              .map((segment) => (
                <EventChip
                  key={calendarEventKey(segment.event)}
                  event={segment.event}
                  className={cn(
                    "relative mx-1 my-px truncate",
                    segment.continuesBefore && "ms-0 rounded-s-none",
                    segment.continuesAfter && "me-0 rounded-e-none",
                  )}
                  style={{
                    gridColumn: `${segment.startColumn + 1} / ${segment.endColumn + 2}`,
                    gridRow: segment.lane + 2,
                  }}
                >
                  {title(segment.event)}
                </EventChip>
              ))}
            <div
              className="pointer-events-none relative flex min-h-0 min-w-0 flex-col gap-px overflow-hidden px-1 pb-1"
              style={{ gridColumn: column + 1, gridRow: listRow }}
            >
              {shownTimed.map((event) => (
                <EventChip
                  key={calendarEventKey(event)}
                  event={event}
                  className="pointer-events-auto flex shrink-0 gap-1"
                >
                  {event.timing.allDay ? null : (
                    <span className="shrink-0 opacity-80">
                      {timeOfDay(locale, event.timing.start, zone)}
                    </span>
                  )}
                  <span className="truncate">{title(event)}</span>
                </EventChip>
              ))}
              {more > 0 ? (
                <button
                  type="button"
                  className="pointer-events-auto shrink-0 cursor-pointer self-start rounded-md px-1.5 text-start text-label text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
                  onClick={() => onOpenDay(day)}
                >
                  {t`+${more} more`}
                </button>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
