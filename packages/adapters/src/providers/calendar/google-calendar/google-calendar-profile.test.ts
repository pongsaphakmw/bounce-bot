import type { CalendarToolCall, McpOwnerCallOutcome } from "@rakazo/adapter-kit";
import type { AppEventDraft } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import calendarsPage1 from "./fixtures/calendars-page-1.json" with { type: "json" };
import calendarsPage2 from "./fixtures/calendars-page-2.json" with { type: "json" };
import eventCreated from "./fixtures/event-created.json" with { type: "json" };
import eventDeleted from "./fixtures/event-deleted.json" with { type: "json" };
import eventUpdated from "./fixtures/event-updated.json" with { type: "json" };
import eventsPage from "./fixtures/events-page.json" with { type: "json" };
import toolsList from "./fixtures/tools-list.json" with { type: "json" };
import { googleCalendarProfile as profile } from "./google-calendar-profile.js";
import { EVENT_NOTIFICATION_LEVEL } from "./google-calendar-tools.js";

// tools-list.json is the server's public tool list, cut to names and input schemas. Every other
// fixture is built from the server's published output schemas, not recorded from an account.

type Args = Record<string, unknown>;

const structured = (payload: unknown): McpOwnerCallOutcome => ({
  status: "ok",
  result: { content: [], structuredContent: payload as Args },
});
const jsonText = (payload: unknown): McpOwnerCallOutcome => ({
  status: "ok",
  result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
});

function fakeServer(answer: (tool: string, args: Args) => McpOwnerCallOutcome) {
  const calls: Array<{ tool: string; args: Args }> = [];
  const call: CalendarToolCall = async (tool, args) => {
    calls.push({ tool, args });
    return answer(tool, args);
  };
  return { call, calls };
}

const always = (outcome: McpOwnerCallOutcome) => fakeServer(() => outcome);

const WINDOW = {
  calendarId: "alex@example.com",
  from: "2026-12-01T00:00:00+07:00",
  to: "2026-12-08T00:00:00+07:00",
  timeZone: "Asia/Bangkok",
};

const timedDraft: AppEventDraft = {
  title: "Design review",
  timing: {
    allDay: false,
    start: "2026-12-04T14:00:00+07:00",
    end: "2026-12-04T15:00:00+07:00",
    timeZone: "Asia/Bangkok",
  },
  location: "Room 4",
  notes: "Bring the notes",
};
const allDayTiming = { allDay: true, start: "2026-12-03", end: "2026-12-06" } as const;

type ListedTool = { name: string; inputSchema?: unknown };

const withTool = (name: string, change: (tool: Args) => Args | undefined): ListedTool[] =>
  (toolsList as ListedTool[]).flatMap((tool) => {
    if (tool.name !== name) return [tool];
    const changed = change(structuredClone(tool) as Args);
    return changed ? [changed as ListedTool] : [];
  });
const withProperty = (tool: string, property: string, change: (schema: Args) => void) =>
  withTool(tool, (entry) => {
    change(
      (entry.inputSchema as { properties: Record<string, Args> }).properties[property] as Args,
    );
    return entry;
  });

describe("matches", () => {
  it("takes the server's tool list and refuses look-alikes", () => {
    expect(profile.matches(toolsList)).toBe(true);

    const renamed = withTool("list_events", (tool) => {
      const schema = tool.inputSchema as { properties: Record<string, unknown> };
      schema.properties.start = schema.properties.startTime;
      delete schema.properties.startTime;
      return tool;
    });
    const demandsMore = withTool("create_event", (tool) => {
      (tool.inputSchema as { required: string[] }).required.push("calendarName");
      return tool;
    });
    const retyped = withProperty("list_events", "pageSize", (schema) => {
      schema.type = "string";
    });
    const noNoneLevel = withProperty("delete_event", "notificationLevel", (schema) => {
      schema.enum = [];
    });
    for (const lookAlike of [
      withTool("delete_event", () => undefined),
      renamed,
      demandsMore,
      retyped,
      noNoneLevel,
    ]) {
      expect(profile.matches(lookAlike)).toBe(false);
    }
  });

  it("does not throw on an empty list or junk entries", () => {
    const junk = [
      null,
      5,
      "list_events",
      { name: 3 },
      { name: "list_events" },
      { name: "list_events", inputSchema: "x" },
      { name: "list_events", inputSchema: { properties: [] } },
      { name: "toString", inputSchema: {} },
      { name: "create_event", inputSchema: { properties: null, required: 4 } },
    ];
    expect(profile.matches([])).toBe(false);
    expect(profile.matches(junk as never)).toBe(false);
    expect(profile.matches(undefined as never)).toBe(false);
  });
});

describe("listCalendars", () => {
  it("follows the server's pages and names a calendar by its title, else its id", async () => {
    const server = fakeServer((_tool, args) =>
      structured(args.pageToken === "calendars-page-2" ? calendarsPage2 : calendarsPage1),
    );
    const result = await profile.listCalendars(server.call);
    expect(result).toEqual({
      ok: true,
      data: [
        { calendarId: "alex@example.com", name: "Alex Example" },
        { calendarId: "team@example.com", name: "Team Planning" },
        { calendarId: "holidays@example.com", name: "Public Holidays" },
        { calendarId: "untitled@example.com", name: "untitled@example.com" },
      ],
    });
    expect(server.calls).toEqual([
      { tool: "list_calendars", args: { pageSize: 250 } },
      { tool: "list_calendars", args: { pageSize: 250, pageToken: "calendars-page-2" } },
    ]);
  });
});

describe("listEvents", () => {
  it("asks for one calendar's window in the display zone, in start order, in the largest pages", async () => {
    const server = always(structured(eventsPage));
    await profile.listEvents(server.call, WINDOW);
    expect(server.calls).toEqual([
      {
        tool: "list_events",
        args: {
          calendarId: "alex@example.com",
          startTime: "2026-12-01T00:00:00",
          endTime: "2026-12-08T00:00:00",
          timeZone: "Asia/Bangkok",
          orderBy: "startTime",
          pageSize: 250,
        },
      },
    ]);
  });

  it("marks a series the list did not expand, and an instance with no original start, as part of a series", async () => {
    const page = {
      events: [
        {
          id: "evt-series",
          summary: "Standup",
          recurrence: ["RRULE:FREQ=DAILY"],
          start: { dateTime: "2026-12-02T09:00:00+07:00" },
          end: { dateTime: "2026-12-02T09:15:00+07:00" },
        },
        {
          id: "evt-weekly_instance",
          summary: "Weekly review",
          recurringEventId: "evt-weekly",
          start: { dateTime: "2026-12-03T10:00:00+07:00" },
          end: { dateTime: "2026-12-03T10:30:00+07:00" },
        },
      ],
    };
    const result = await profile.listEvents(always(structured(page)).call, WINDOW);
    expect(result.ok && result.data.events.map((event) => event.occurrence)).toEqual([
      { seriesId: "evt-series", start: "2026-12-02T09:00:00+07:00" },
      { seriesId: "evt-weekly", start: "2026-12-03T10:00:00+07:00" },
    ]);
  });

  it("maps timed, all-day, repeating, html and unplaced events", async () => {
    const result = await profile.listEvents(always(structured(eventsPage)).call, WINDOW);
    expect(result).toEqual({
      ok: true,
      data: {
        truncated: false,
        writable: true,
        events: [
          {
            id: "evt-timed",
            title: "Planning sync",
            location: "Room 4",
            timing: {
              allDay: false,
              start: "2026-12-01T10:00:00+07:00",
              end: "2026-12-01T11:00:00+07:00",
              timeZone: "Asia/Bangkok",
            },
          },
          { id: "evt-allday", title: "Team offsite", timing: allDayTiming },
          {
            id: "evt-weekly_20261208T020000Z",
            title: "Weekly review",
            timing: {
              allDay: false,
              start: "2026-12-08T10:00:00+07:00",
              end: "2026-12-08T10:30:00+07:00",
              timeZone: "Asia/Bangkok",
            },
            occurrence: { seriesId: "evt-weekly", start: "2026-12-08T09:00:00+07:00" },
          },
          {
            id: "evt-html",
            title: "Quarterly notes",
            notes: "Agenda & goals\n- Budget\n- Hiring\nIs 2 < 3?\nThanks",
            timing: {
              allDay: false,
              start: "2026-12-10T10:00:00+07:00",
              end: "2026-12-10T11:00:00+07:00",
              timeZone: "Asia/Bangkok",
            },
          },
          {
            id: "evt-floating",
            title: "",
            timing: {
              allDay: false,
              start: "2026-12-11T09:00:00+01:00",
              end: "2026-12-11T09:30:00+01:00",
              timeZone: "Europe/Zurich",
            },
          },
        ],
      },
    });
  });

  it("reads a time in the event's zone, else the calendar's, else the query's", async () => {
    const at = { dateTime: "2026-12-01T03:00:00Z" };
    const events = [
      { id: "own", start: { ...at, timeZone: "Europe/Zurich" }, end: at },
      { id: "invalid", start: { ...at, timeZone: "Mars/Olympus" }, end: at },
      { id: "none", start: at, end: at },
    ];
    const zones = async (page: Args) => {
      const result = await profile.listEvents(always(structured(page)).call, WINDOW);
      if (!result.ok) throw new Error("the read failed");
      return result.data.events.map((event) =>
        event.timing.allDay ? undefined : [event.timing.start, event.timing.timeZone],
      );
    };
    expect(await zones({ events, timeZone: "Asia/Tokyo" })).toEqual([
      ["2026-12-01T04:00:00+01:00", "Europe/Zurich"],
      ["2026-12-01T12:00:00+09:00", "Asia/Tokyo"],
      ["2026-12-01T12:00:00+09:00", "Asia/Tokyo"],
    ]);
    expect(await zones({ events })).toEqual([
      ["2026-12-01T04:00:00+01:00", "Europe/Zurich"],
      ["2026-12-01T10:00:00+07:00", "Asia/Bangkok"],
      ["2026-12-01T10:00:00+07:00", "Asia/Bangkok"],
    ]);
  });

  it("says whether the calendar is writable from the access role, when it gives one", async () => {
    const writable = async (accessRole?: string) => {
      const result = await profile.listEvents(
        always(structured({ events: [], accessRole })).call,
        WINDOW,
      );
      return result.ok ? result.data.writable : "failed";
    };
    expect(await writable("writer")).toBe(true);
    expect(await writable("reader")).toBe(false);
    expect(await writable("writerWithoutPrivateAccess")).toBe(false);
    expect(await writable()).toBeUndefined();
  });

  it("reads an answer given as JSON text the same as structured content", async () => {
    const fromText = await profile.listEvents(always(jsonText(eventsPage)).call, WINDOW);
    expect(fromText).toEqual(await profile.listEvents(always(structured(eventsPage)).call, WINDOW));
    expect(fromText.ok && fromText.data.events).toHaveLength(5);
  });

  it("stops after about 500 events and says so", async () => {
    const server = fakeServer((_tool, args) => {
      const page = args.pageToken === undefined ? 1 : Number(String(args.pageToken).slice(-1));
      return structured({
        events: Array.from({ length: 250 }, (_, index) => ({
          id: `evt-${page}-${index}`,
          start: { date: "2026-12-01" },
          end: { date: "2026-12-02" },
        })),
        nextPageToken: `page-${page + 1}`,
      });
    });
    const result = await profile.listEvents(server.call, WINDOW);
    expect(server.calls).toHaveLength(2);
    expect(result.ok && [result.data.events.length, result.data.truncated]).toEqual([500, true]);
  });

  it("stops following pages that never end, even when they are empty", async () => {
    let pages = 0;
    const server = fakeServer(() => {
      pages += 1;
      return structured({ events: [], nextPageToken: `page-${pages}` });
    });
    const result = await profile.listEvents(server.call, WINDOW);
    expect(server.calls).toHaveLength(10);
    expect(result.ok && result.data.truncated).toBe(true);
  });
});

describe("writes", () => {
  it("creates a timed event in its own zone, with the notification level set", async () => {
    const server = always(structured(eventCreated));
    const result = await profile.createEvent(server.call, {
      calendarId: "alex@example.com",
      event: timedDraft,
      idempotencyKey: "key-1",
    });
    expect(server.calls).toEqual([
      {
        tool: "create_event",
        args: {
          calendarId: "alex@example.com",
          summary: "Design review",
          startTime: "2026-12-04T14:00:00",
          endTime: "2026-12-04T15:00:00",
          timeZone: "Asia/Bangkok",
          location: "Room 4",
          description: "Bring the notes",
          notificationLevel: EVENT_NOTIFICATION_LEVEL,
        },
      },
    ]);
    expect(result).toEqual({
      ok: true,
      data: {
        id: "evt-new",
        title: "Design review",
        location: "Room 4",
        notes: "Bring the notes",
        timing: timedDraft.timing,
      },
    });
  });

  it("creates an all-day event as midnights, the end the day after the last day", async () => {
    const server = always(structured(eventCreated));
    await profile.createEvent(server.call, {
      calendarId: "alex@example.com",
      event: { title: "Team offsite", timing: allDayTiming },
      idempotencyKey: "key-2",
    });
    expect(server.calls[0]?.args).toEqual({
      calendarId: "alex@example.com",
      summary: "Team offsite",
      startTime: "2026-12-03T00:00:00",
      endTime: "2026-12-06T00:00:00",
      allDay: true,
      notificationLevel: EVENT_NOTIFICATION_LEVEL,
    });
  });

  it("updates only what changed, and sends an emptied field as empty", async () => {
    const server = always(structured(eventUpdated));
    const target = { calendarId: "alex@example.com", eventId: "evt-timed" };
    const renamed = await profile.updateEvent(server.call, {
      ...target,
      changes: { title: "Planning sync (moved)" },
    });
    await profile.updateEvent(server.call, {
      ...target,
      changes: { timing: allDayTiming, location: "" },
    });
    await profile.updateEvent(server.call, { ...target, changes: { timing: timedDraft.timing } });
    const base = { ...target, notificationLevel: EVENT_NOTIFICATION_LEVEL };
    expect(server.calls.map((call) => call.args)).toEqual([
      { ...base, summary: "Planning sync (moved)" },
      {
        ...base,
        location: "",
        startTime: "2026-12-03T00:00:00",
        endTime: "2026-12-06T00:00:00",
        allDay: true,
      },
      {
        ...base,
        startTime: "2026-12-04T14:00:00",
        endTime: "2026-12-04T15:00:00",
        timeZone: "Asia/Bangkok",
        allDay: false,
      },
    ]);
    expect(renamed.ok && renamed.data.title).toBe("Planning sync (moved)");
  });

  it("removes an event by its id without reading the answer", async () => {
    const server = always(structured(eventDeleted));
    const result = await profile.removeEvent(server.call, {
      calendarId: "alex@example.com",
      eventId: "evt-timed",
    });
    expect(result).toEqual({ ok: true, data: undefined });
    expect(server.calls).toEqual([
      {
        tool: "delete_event",
        args: {
          eventId: "evt-timed",
          calendarId: "alex@example.com",
          notificationLevel: EVENT_NOTIFICATION_LEVEL,
        },
      },
    ]);
  });
});

describe("failures", () => {
  const target = { calendarId: "alex@example.com", eventId: "evt-timed" };

  it("reports a call that did not reach an answer as a transport failure", async () => {
    const outcome: McpOwnerCallOutcome = {
      status: "needs_sign_in",
      httpStatus: 401,
      message: "no",
    };
    const server = always(outcome);
    const failure = { ok: false, failure: { reason: "transport", outcome } };
    expect(await profile.listCalendars(server.call)).toEqual(failure);
    expect(await profile.listEvents(server.call, WINDOW)).toEqual(failure);
    expect(await profile.removeEvent(server.call, target)).toEqual(failure);
  });

  it("reads a tool error's status or code, and otherwise calls it a failure", async () => {
    const error = (content: Args | string): McpOwnerCallOutcome => ({
      status: "ok",
      result:
        typeof content === "string"
          ? { isError: true, content: [{ type: "text", text: content }] }
          : { isError: true, content: [], structuredContent: content },
    });
    const reasonOf = async (outcome: McpOwnerCallOutcome) => {
      const result = await profile.removeEvent(always(outcome).call, target);
      return result.ok ? "ok" : result.failure.reason;
    };
    expect(await reasonOf(error({ error: { code: 404, status: "NOT_FOUND" } }))).toBe("not_found");
    expect(await reasonOf(error(JSON.stringify({ code: 403 })))).toBe("forbidden");
    expect(await reasonOf(error("Something went wrong"))).toBe("failed");
  });

  it("treats an unreadable answer as a failed read, and as an uncertain write", async () => {
    const unreadable = always(structured({ unexpected: true }));
    expect(await profile.listCalendars(always(jsonText("[]")).call)).toEqual({
      ok: false,
      failure: { reason: "failed" },
    });
    const created = await profile.createEvent(unreadable.call, {
      calendarId: "alex@example.com",
      event: timedDraft,
      idempotencyKey: "key-3",
    });
    const updated = await profile.updateEvent(unreadable.call, {
      ...target,
      changes: { title: "x" },
    });
    for (const result of [created, updated]) {
      expect(result.ok === false && result.failure).toMatchObject({
        reason: "transport",
        outcome: { status: "uncertain" },
      });
    }
  });
});
