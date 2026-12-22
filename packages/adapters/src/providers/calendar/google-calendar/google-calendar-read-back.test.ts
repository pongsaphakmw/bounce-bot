import { describe, expect, it } from "vitest";
import eventCreated from "./fixtures/event-created.json" with { type: "json" };
import eventsPage from "./fixtures/events-page.json" with { type: "json" };
import { createdEventReadBack as created } from "./google-calendar-read-back.js";

const lost = created.lost!;
const structured = (payload: object) => ({ content: [], structuredContent: payload });
const refused = (payload: object) => ({
  content: [{ type: "text", text: JSON.stringify(payload) }],
  isError: true,
});
const WRITE = {
  calendarId: "alex@example.com",
  summary: "Design review",
  startTime: "2026-12-04T14:00:00",
  endTime: "2026-12-04T15:00:00",
  timeZone: "Asia/Bangkok",
};

describe("an event the server gave an id", () => {
  const answer = structured(eventCreated);
  const there = (read: unknown) => created.there(read, WRITE, answer);

  it("is read by that id in the same calendar", () => {
    expect(created.args(WRITE, answer)).toEqual({
      eventId: "evt-new",
      calendarId: "alex@example.com",
    });
    expect(created.args(WRITE, structured({}))).toBeUndefined();
  });

  it("is missing only when the server says so or shows it deleted", () => {
    expect(there(structured(eventCreated))).toBe(true);
    expect(there(refused({ error: { code: 404, status: "NOT_FOUND" } }))).toBe(false);
    expect(there(structured({ ...eventCreated, status: "cancelled" }))).toBe(false);
    expect(there(refused({ error: { code: 403, status: "PERMISSION_DENIED" } }))).toBeUndefined();
    expect(there(structured({ ...eventCreated, id: "evt-other" }))).toBeUndefined();
    expect(there(structured({}))).toBeUndefined();
  });
});

describe("an event whose answer was lost", () => {
  const since = new Date();
  const count = (events: unknown[], write: Record<string, unknown> = WRITE, more: object = {}) =>
    lost.matches(structured({ timeZone: "Asia/Bangkok", events, ...more }), write, since);

  it.each([
    ["it repeats", { ...WRITE, recurrenceData: ["RRULE:FREQ=DAILY"] }],
    ["it has no title", { ...WRITE, summary: undefined }],
    ["it has no length", { ...WRITE, endTime: WRITE.startTime }],
  ])("is not looked for when %s", (_case, write) => {
    expect(lost.args(write, since)).toBeUndefined();
  });

  it("matches the exact title and start in the event's own window", () => {
    expect(lost.args(WRITE, since)).toMatchObject({
      calendarId: "alex@example.com",
      startTime: WRITE.startTime,
      endTime: WRITE.endTime,
      timeZone: "Asia/Bangkok",
    });
    const readable = eventsPage.events.slice(0, 5);
    expect(count([...readable, eventCreated])).toBe(1);
    expect(count([eventCreated, { ...eventCreated, id: "evt-twin" }])).toBe(2);
    expect(count([{ ...eventCreated, status: "cancelled" }])).toBe(0);
    expect(count([{ ...eventCreated, start: { dateTime: "2026-12-04T14:30:00+07:00" } }])).toBe(0);
    expect(
      count(readable, {
        summary: "Team offsite",
        startTime: "2026-12-03",
        endTime: "2026-12-06",
        allDay: true,
      }),
    ).toBe(1);
  });

  it("settles nothing on a page that may leave out a match", () => {
    expect(count([eventCreated], WRITE, { nextPageToken: "next" })).toBeUndefined();
    expect(count([eventCreated, { id: "evt-no-start" }])).toBeUndefined();
    expect(lost.matches(refused({ error: { code: 500 } }), WRITE, since)).toBeUndefined();
  });
});
