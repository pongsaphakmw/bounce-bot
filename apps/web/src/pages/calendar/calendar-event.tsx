import { Trans, useLingui } from "@lingui/react/macro";
import type { AppCalendarEvent } from "@rakazo/contracts";
import { Button, cn, Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@rakazo/ui-web";
import { CalendarDays, Clock, MapPin, Pencil, Trash2 } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { createContext, use, useRef, useState } from "react";
import { IconTooltip } from "../../components/IconTooltip";
import { eventOwnZone, eventWhen } from "./calendar-format";

export type EventAction = (event: AppCalendarEvent, trigger: HTMLElement | null) => void;

/** What every event on the page needs to describe itself and offer its actions. */
export type CalendarEventsContext = {
  locale: string;
  zone: string;
  /** The calendar's name, or null when the page has only one calendar. */
  calendarName: (event: AppCalendarEvent) => string | null;
  onEdit: EventAction;
  onDelete: EventAction;
};

export const CalendarEvents = createContext<CalendarEventsContext | null>(null);

function useCalendarEvents(): CalendarEventsContext {
  const context = use(CalendarEvents);
  if (!context) throw new Error("Calendar events need their page.");
  return context;
}

export function useEventTitle() {
  const { t } = useLingui();
  return (event: AppCalendarEvent) => event.title.trim() || t`(No title)`;
}

/**
 * One event on the grid: own events filled with ink, connected ones outlined, as the app has
 * no per-calendar colors. Pressing it opens the event's details.
 */
export function EventChip({
  event,
  className,
  style,
  children,
}: {
  event: AppCalendarEvent;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const { locale, zone } = useCalendarEvents();
  const title = useEventTitle();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const own = event.ref.calendar.source === "own";
  return (
    // Modal, so pressing the grid to close it does not also start a new event there.
    <Popover open={open} onOpenChange={setOpen} modal>
      <PopoverTrigger
        ref={trigger}
        data-testid="calendar-event"
        data-source={own ? "own" : "connector"}
        aria-label={`${title(event)}, ${eventWhen(locale, event.timing, zone)}`}
        className={cn(
          "min-w-0 cursor-pointer overflow-hidden rounded-md px-1.5 text-start text-label outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
          own
            ? "bg-primary text-primary-foreground hover:bg-primary-hover"
            : "border border-border bg-card text-foreground hover:bg-accent",
          className,
        )}
        style={style}
      >
        {children}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-(--available-width)">
        <EventDetails event={event} trigger={trigger} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

function EventDetails({
  event,
  trigger,
  close,
}: {
  event: AppCalendarEvent;
  trigger: { current: HTMLButtonElement | null };
  close: () => void;
}) {
  const { t } = useLingui();
  const { locale, zone, calendarName, onEdit, onDelete } = useCalendarEvents();
  const title = useEventTitle();
  const ownZone = eventOwnZone(event.timing, zone);
  const calendar = calendarName(event);
  const act = (action: EventAction) => () => {
    close();
    action(event, trigger.current);
  };
  return (
    <div className="flex flex-col gap-2" data-testid="calendar-event-details">
      <div className="flex items-start gap-1">
        <PopoverTitle className="min-w-0 flex-1 py-1 text-body-lg break-words" dir="auto">
          {title(event)}
        </PopoverTitle>
        {event.editable ? (
          <>
            <IconTooltip label={t`Edit event`}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`Edit event`}
                className="text-muted-foreground"
                onClick={act(onEdit)}
              >
                <Pencil />
              </Button>
            </IconTooltip>
            <IconTooltip label={t`Delete event`}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`Delete event`}
                className="text-muted-foreground"
                onClick={act(onDelete)}
              >
                <Trash2 />
              </Button>
            </IconTooltip>
          </>
        ) : null}
      </div>
      {event.occurrence && !event.editable ? (
        <p className="text-muted-foreground">
          <Trans>Repeating events from this calendar can't be changed here.</Trans>
        </p>
      ) : null}
      <DetailRow icon={<Clock />}>
        <p>{eventWhen(locale, event.timing, zone)}</p>
        {ownZone ? (
          <p className="text-muted-foreground">{eventWhen(locale, event.timing, ownZone, true)}</p>
        ) : null}
      </DetailRow>
      {event.location ? (
        <DetailRow icon={<MapPin />}>
          <p className="break-words" dir="auto">
            {event.location}
          </p>
        </DetailRow>
      ) : null}
      {event.notes ? (
        <p
          className="max-h-48 overflow-y-auto break-words whitespace-pre-wrap text-muted-foreground"
          dir="auto"
        >
          {event.notes}
        </p>
      ) : null}
      {calendar ? (
        <DetailRow icon={<CalendarDays />}>
          <p className="text-muted-foreground">{calendar}</p>
        </DetailRow>
      ) : null}
    </div>
  );
}

function DetailRow({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex gap-2 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground">
      {icon}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
