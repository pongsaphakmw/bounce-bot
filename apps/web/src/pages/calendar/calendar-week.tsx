import type { AppCalendarEvent } from "@rakazo/contracts";
import type { DayKey, PlacedEvent, WeekRange } from "@rakazo/core";
import { calendarEventKey, dayTimeBlocks, weekLanes } from "@rakazo/core";
import { cn } from "@rakazo/ui-web";
import type { MouseEvent } from "react";
import { useLayoutEffect, useRef } from "react";
import { EventChip, useEventTitle } from "./calendar-event";
import { dayOfMonth, hourLabel, minutesIntoDay, timeOfDay, weekdayShort } from "./calendar-format";

const HOUR_PX = 48;
const SLOT_MINUTES = 30;
/** Short events still get room for their title. */
const MIN_BLOCK_MINUTES = 30;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const GUTTER = "3.5rem";
const columns = { gridTemplateColumns: `${GUTTER} repeat(7, minmax(0, 1fr))` };

export function WeekView({
  week,
  placed,
  today,
  now,
  locale,
  zone,
  onCreate,
}: {
  week: WeekRange;
  placed: readonly PlacedEvent<AppCalendarEvent>[];
  today: DayKey;
  now: number;
  locale: string;
  zone: string;
  onCreate: (day: DayKey, start: { allDay: true } | { minute: number }) => void;
}) {
  const title = useEventTitle();
  const lanes = weekLanes(placed, week.from);
  const scroller = useRef<HTMLDivElement>(null);
  const nowMinute = minutesIntoDay(now, zone);
  const showsToday = week.days.includes(today);

  // Opens near the current time on this week, at 8:00 on any other.
  useLayoutEffect(() => {
    if (!scroller.current) return;
    const hour = showsToday ? Math.max(0, nowMinute / 60 - 1) : 8;
    scroller.current.scrollTop = hour * HOUR_PX;
  }, [week.from]);

  const createAt = (day: DayKey) => (event: MouseEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    const offset = event.clientY - event.currentTarget.getBoundingClientRect().top;
    const minute = Math.floor((offset / HOUR_PX) * (60 / SLOT_MINUTES)) * SLOT_MINUTES;
    onCreate(day, { minute: Math.min(Math.max(minute, 0), 24 * 60 - SLOT_MINUTES) });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="calendar-week">
      <div className="grid border-b" style={columns}>
        <div />
        {week.days.map((day) => (
          <div
            key={day}
            aria-current={day === today ? "date" : undefined}
            className="flex min-w-0 flex-col items-start gap-0.5 overflow-hidden border-s px-1 py-1.5 sm:flex-row sm:items-center sm:gap-1.5 sm:px-2"
          >
            <span className="text-label text-muted-foreground">{weekdayShort(locale, day)}</span>
            <span
              className={cn(
                "grid min-w-6 place-items-center rounded-full px-1 text-label",
                day === today && "bg-primary font-medium text-primary-foreground",
              )}
            >
              {dayOfMonth(day)}
            </span>
          </div>
        ))}
      </div>
      <div
        className="grid border-b"
        data-testid="calendar-all-day"
        style={{
          ...columns,
          gridTemplateRows: `repeat(${Math.max(lanes.laneCount, 1)}, 1.375rem)`,
        }}
      >
        {week.days.map((day, column) => (
          <div
            key={day}
            aria-hidden="true"
            className="border-s"
            style={{ gridColumn: column + 2, gridRow: "1 / -1" }}
            onClick={() => onCreate(day, { allDay: true })}
          />
        ))}
        {lanes.segments.map((segment) => (
          <EventChip
            key={calendarEventKey(segment.event)}
            event={segment.event}
            className={cn(
              "relative mx-1 my-px truncate",
              segment.continuesBefore && "ms-0 rounded-s-none",
              segment.continuesAfter && "me-0 rounded-e-none",
            )}
            style={{
              gridColumn: `${segment.startColumn + 2} / ${segment.endColumn + 3}`,
              gridRow: segment.lane + 1,
            }}
          >
            {title(segment.event)}
          </EventChip>
        ))}
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="relative grid" style={{ ...columns, height: 24 * HOUR_PX }}>
          <div className="relative" aria-hidden="true">
            {HOURS.slice(1).map((hour) => (
              <span
                key={hour}
                className="absolute end-2 -translate-y-1/2 text-label text-muted-foreground"
                style={{ top: hour * HOUR_PX }}
              >
                {hourLabel(locale, hour)}
              </span>
            ))}
          </div>
          {HOURS.slice(1).map((hour) => (
            <div
              key={hour}
              aria-hidden="true"
              className="pointer-events-none absolute end-0 border-t"
              style={{ top: hour * HOUR_PX, insetInlineStart: GUTTER }}
            />
          ))}
          {week.days.map((day) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut; New event does the same from the keyboard.
            // biome-ignore lint/a11y/useKeyWithClickEvents: a pointer shortcut; New event does the same from the keyboard.
            <div
              key={day}
              data-testid={`calendar-day-${day}`}
              className="relative border-s"
              onClick={createAt(day)}
            >
              {dayTimeBlocks(placed, day, MIN_BLOCK_MINUTES).map((block) => {
                const height = ((block.end - block.start) / 60) * HOUR_PX;
                const { timing } = block.event;
                return (
                  <EventChip
                    key={calendarEventKey(block.event)}
                    event={block.event}
                    className="absolute flex flex-col py-0.5 leading-tight"
                    style={{
                      top: (block.start / 60) * HOUR_PX,
                      height: height - 1,
                      insetInlineStart: `${(block.column / block.columns) * 100}%`,
                      width: `calc(${100 / block.columns}% - 2px)`,
                    }}
                  >
                    <span className="truncate font-medium">{title(block.event)}</span>
                    {height >= 36 && !timing.allDay ? (
                      <span className="truncate opacity-80">
                        {timeOfDay(locale, timing.start, zone)}
                      </span>
                    ) : null}
                  </EventChip>
                );
              })}
              {day === today ? (
                <div
                  aria-hidden="true"
                  data-testid="calendar-now"
                  className="pointer-events-none absolute inset-x-0 z-10 border-t-2 border-primary"
                  style={{ top: (nowMinute / 60) * HOUR_PX }}
                />
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
