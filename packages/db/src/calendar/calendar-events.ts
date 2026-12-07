import type { AppCalendarEvent, AppEventDraft } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "../database/client.js";
import { isRecordNotFound, isUniqueViolation } from "../database/prisma-errors.js";

/** The member whose own calendar it is. Every read and write is limited to their rows. */
export type CalendarOwner = { spaceId: string; userId: string };
type Store = Pick<PrismaClient, "calendarEvent">;
type EventTiming = AppCalendarEvent["timing"];

/** No zone is more than 14 hours from UTC, so a day there starts and ends within this of UTC's. */
const ALL_DAY_SPAN_MARGIN_MS = 14 * 3_600_000;

const calendarEventSelect = {
  id: true,
  title: true,
  location: true,
  notes: true,
  allDay: true,
  startAt: true,
  endAt: true,
  startDate: true,
  endDate: true,
  timeZone: true,
} as const;
type CalendarEventRow = Prisma.CalendarEventGetPayload<{ select: typeof calendarEventSelect }>;

const day = (date: Date) => date.toISOString().slice(0, 10);

function rowTiming(row: CalendarEventRow): EventTiming {
  if (row.allDay) return { allDay: true, start: day(row.startDate!), end: day(row.endDate!) };
  return {
    allDay: false,
    start: row.startAt!.toISOString(),
    end: row.endAt!.toISOString(),
    timeZone: row.timeZone!,
  };
}

function calendarEventDto(row: CalendarEventRow): AppCalendarEvent {
  return {
    ref: { calendar: { source: "own" }, eventId: row.id },
    title: row.title,
    timing: rowTiming(row),
    ...(row.location ? { location: row.location } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
    editable: true,
  };
}

/** Every timing column, the unused set cleared, so a change between timed and all-day is whole. */
function timingColumns(timing: EventTiming) {
  if (timing.allDay) {
    // A date alone parses as midnight UTC, which is how Postgres stores the date.
    const startDate = new Date(timing.start);
    const endDate = new Date(timing.end);
    return {
      allDay: true,
      startDate,
      endDate,
      startAt: null,
      endAt: null,
      timeZone: null,
      spanStart: new Date(startDate.getTime() - ALL_DAY_SPAN_MARGIN_MS),
      spanEnd: new Date(endDate.getTime() + ALL_DAY_SPAN_MARGIN_MS),
    };
  }
  const startAt = new Date(timing.start);
  const endAt = new Date(timing.end);
  return {
    allDay: false,
    startAt,
    endAt,
    timeZone: timing.timeZone,
    startDate: null,
    endDate: null,
    spanStart: startAt,
    spanEnd: endAt,
  };
}

/** An empty location or notes is none. */
const optionalText = (value: string | undefined) =>
  value === undefined ? undefined : value || null;

/**
 * The owner's events whose span meets `start` to `end`, earliest first. Spans are bounds for every
 * zone, so the caller places each event exactly.
 */
export async function listCalendarEvents(
  store: Store,
  owner: CalendarOwner,
  range: { start: Date; end: Date },
): Promise<AppCalendarEvent[]> {
  const rows = await store.calendarEvent.findMany({
    where: {
      spaceId: owner.spaceId,
      userId: owner.userId,
      spanStart: { lt: range.end },
      spanEnd: { gt: range.start },
    },
    orderBy: [{ spanStart: "asc" }, { id: "asc" }],
    select: calendarEventSelect,
  });
  return rows.map(calendarEventDto);
}

function findOwnRow(store: Store, owner: CalendarOwner, where: Prisma.CalendarEventWhereInput) {
  return store.calendarEvent.findFirst({
    where: { ...where, spaceId: owner.spaceId, userId: owner.userId },
    select: calendarEventSelect,
  });
}

/** Saves a new event. A repeat of the same `clientNonce` returns the event the first one saved. */
export async function createCalendarEvent(
  store: Store,
  owner: CalendarOwner,
  input: { event: AppEventDraft; clientNonce: string },
): Promise<AppCalendarEvent> {
  const { clientNonce, event } = input;
  const saved = await findOwnRow(store, owner, { clientNonce });
  if (saved) return calendarEventDto(saved);
  try {
    const row = await store.calendarEvent.create({
      data: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        clientNonce,
        title: event.title,
        location: optionalText(event.location),
        notes: optionalText(event.notes),
        ...timingColumns(event.timing),
      },
      select: calendarEventSelect,
    });
    return calendarEventDto(row);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const raced = await findOwnRow(store, owner, { clientNonce });
    if (!raced) throw error;
    return calendarEventDto(raced);
  }
}

/** Changes the fields given. Null when the owner has no such event. */
export async function updateCalendarEvent(
  store: Store,
  owner: CalendarOwner,
  id: string,
  changes: Partial<AppEventDraft>,
): Promise<AppCalendarEvent | null> {
  // Encrypted columns are written by id after a read that proves the row is the owner's.
  if (!(await findOwnRow(store, owner, { id }))) return null;
  try {
    const row = await store.calendarEvent.update({
      where: { id, spaceId: owner.spaceId, userId: owner.userId },
      data: {
        title: changes.title,
        location: optionalText(changes.location),
        notes: optionalText(changes.notes),
        ...(changes.timing ? timingColumns(changes.timing) : {}),
      },
      select: calendarEventSelect,
    });
    return calendarEventDto(row);
  } catch (error) {
    // Deleted since the read.
    if (isRecordNotFound(error)) return null;
    throw error;
  }
}

/** False when the owner has no such event. */
export async function deleteCalendarEvent(
  store: Store,
  owner: CalendarOwner,
  id: string,
): Promise<boolean> {
  const { count } = await store.calendarEvent.deleteMany({
    where: { id, spaceId: owner.spaceId, userId: owner.userId },
  });
  return count > 0;
}
