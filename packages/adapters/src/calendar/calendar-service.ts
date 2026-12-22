import type {
  AppCalendarEvent,
  AppCalendarSource,
  CalendarEventsInput,
  CalendarEventsOutput,
  CalendarSourcesOutput,
  CreateCalendarEventInput,
  RemoveCalendarEventInput,
  UpdateCalendarEventInput,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { CalendarOwner, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  calendarChangesScope,
  createCalendarEvent,
  deleteCalendarEvent,
  listCalendarEvents,
  updateCalendarEvent,
} from "@rakazo/db";
import { CalendarUnsupportedError } from "./calendar-errors.js";
import { calendarWindow, inCalendarWindow } from "./calendar-window.js";
import type { ConnectedCalendarDeps } from "./connected-calendars.js";
import { ConnectedCalendars } from "./connected-calendars.js";

const OWN_SOURCE: AppCalendarSource = {
  source: "own",
  calendars: [
    {
      ref: { source: "own" },
      name: "",
      writable: true,
      defaultVisible: true,
      supports: { recurrence: false, editOccurrence: false, removeSeries: false },
    },
  ],
};

/** Own events have no series. */
function assertOwnScope(scope: "this" | "series") {
  if (scope === "series")
    throw new CalendarUnsupportedError("Events in your own calendar do not repeat.");
}

const notFound = () => new ClientError("NOT_FOUND", "This event no longer exists.");

/** The calendar page's reads and writes, for one member in one Space. */
export class CalendarService {
  private readonly connected?: ConnectedCalendars;

  constructor(
    private readonly deps: {
      prisma: Pick<PrismaClient, "calendarEvent" | "mcpServer" | "spacePolicy">;
      events: Pick<ThreadEvents, "publishSpaceChange">;
      /** The member's own MCP servers as calendar sources. Without it only own events are served. */
      mcp?: Omit<ConnectedCalendarDeps, "prisma">;
    },
  ) {
    if (deps.mcp)
      this.connected = new ConnectedCalendars(
        { prisma: deps.prisma, ...deps.mcp },
        async (actor) => {
          await this.changed(actor);
        },
      );
  }

  async sources(
    actor: CalendarOwner,
    input: { refresh?: boolean } = {},
  ): Promise<CalendarSourcesOutput> {
    const connected = (await this.connected?.sources(actor, input.refresh === true)) ?? [];
    return { sources: [OWN_SOURCE, ...connected] };
  }

  async events(actor: CalendarOwner, input: CalendarEventsInput): Promise<CalendarEventsOutput> {
    const window = calendarWindow(input);
    const showsOwn = !input.calendars || input.calendars.some((ref) => ref.source === "own");
    const [own, connected] = await Promise.all([
      showsOwn ? listCalendarEvents(this.deps.prisma, actor, window) : [],
      this.connected?.events(actor, window, input.timeZone, input.calendars),
    ]);
    return {
      events: [
        ...own.filter((event) => inCalendarWindow(event.timing, window)),
        ...(connected?.events ?? []),
      ],
      sources: connected?.sources ?? [],
    };
  }

  async createEvent(
    actor: CalendarOwner,
    input: CreateCalendarEventInput,
  ): Promise<AppCalendarEvent> {
    if (input.calendar.source === "connector")
      return this.connectedCalendars().createEvent(actor, input.calendar, input);
    const event = await createCalendarEvent(this.deps.prisma, actor, input);
    await this.changed(actor);
    return event;
  }

  /** `occurrenceStart` on an own event is ignored: own events have no occurrences. */
  async updateEvent(
    actor: CalendarOwner,
    input: UpdateCalendarEventInput,
  ): Promise<AppCalendarEvent> {
    const { calendar } = input.ref;
    if (calendar.source === "connector")
      return this.connectedCalendars().updateEvent(actor, calendar, input);
    assertOwnScope(input.scope);
    const event = await updateCalendarEvent(
      this.deps.prisma,
      actor,
      input.ref.eventId,
      input.changes,
    );
    if (!event) throw notFound();
    await this.changed(actor);
    return event;
  }

  async removeEvent(actor: CalendarOwner, input: RemoveCalendarEventInput): Promise<{ ok: true }> {
    const { calendar } = input.ref;
    if (calendar.source === "connector")
      return this.connectedCalendars().removeEvent(actor, calendar, input);
    assertOwnScope(input.scope);
    if (!(await deleteCalendarEvent(this.deps.prisma, actor, input.ref.eventId))) throw notFound();
    await this.changed(actor);
    return { ok: true };
  }

  private connectedCalendars(): ConnectedCalendars {
    if (!this.connected)
      throw new ClientError("NOT_FOUND", "This calendar is no longer connected.");
    return this.connected;
  }

  private changed(actor: CalendarOwner) {
    return this.deps.events.publishSpaceChange?.(
      calendarChangesScope(actor.spaceId, actor.userId),
      "calendar",
    );
  }
}
