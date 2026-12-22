import type {
  CalendarToolFailure,
  CalendarToolProfile,
  McpOwnerCallOutcome,
  ProfileEvent,
  ProfileResult,
} from "@rakazo/adapter-kit";
import { flush } from "@rakazo/core/test-async";
import type { DbContext } from "@rakazo/db";
import { calendarChangesScope, currentDbContext } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { McpOAuthSummary } from "../mcp/oauth/mcp-oauth.js";
import { CalendarService } from "./calendar-service.js";

const actor = { spaceId: "space-1", userId: "user-1" };
const week = { from: "2026-12-07", to: "2026-12-14", timeZone: "UTC" };
const SIGNED_IN: McpOAuthSummary = {
  status: "connected",
  clientId: null,
  credential: true,
  hasBearerToken: false,
  authorizationServer: null,
  defaultClient: false,
};

type Row = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  transport: string;
  endpoint: string | null;
  secretId: string | null;
  enabled: boolean;
  allSpaces: boolean;
  availableIn: Array<{ spaceId: string }>;
  revision: number;
  calendarProfile: string | null;
  calendarProfileRevision: number | null;
  healthStatus: string;
  healthMessage: string | null;
  healthToolCount: number | null;
  healthCheckedAt: Date | null;
};

const server = (id: string, overrides: Partial<Row> = {}): Row => ({
  id,
  spaceId: actor.spaceId,
  userId: actor.userId,
  name: `Server ${id}`,
  transport: "streamable_http",
  endpoint: "https://mcp.example.test/mcp",
  secretId: null,
  enabled: true,
  allSpaces: false,
  availableIn: [],
  revision: 2,
  calendarProfile: "fake-calendar",
  calendarProfileRevision: 2,
  healthStatus: "ok",
  healthMessage: null,
  healthToolCount: 5,
  healthCheckedAt: null,
  ...overrides,
});

type Where = {
  id?: string;
  enabled?: boolean;
  userId?: string;
  OR?: Array<{
    spaceId?: string;
    allSpaces?: boolean;
    availableIn?: { some: { spaceId: string } };
  }>;
  AND?: Array<{
    OR?: Array<{
      id?: { in: string[] };
      installId?: { in: string[] } | null;
      user?: { members: { some: { organization: { allowPersonalMcp: boolean } } } };
    }>;
  }>;
};

/** Applies the filter `ownMcpServerIn` builds, so a read that asks for too much finds nothing. */
function matches(row: Row, where: Where, personalMcp: boolean): boolean {
  const { id, enabled, userId, OR, AND = [], ...rest } = where;
  if (Object.keys(rest).length > 0) throw new Error("unsupported filter");
  return (
    (id === undefined || row.id === id) &&
    (enabled === undefined || row.enabled === enabled) &&
    (userId === undefined || row.userId === userId) &&
    AND.every(
      (policy) =>
        !policy.OR ||
        policy.OR.some(
          (tool) =>
            tool.id?.in.includes(row.id) ||
            tool.user?.members.some.organization.allowPersonalMcp === personalMcp,
        ),
    ) &&
    (OR === undefined ||
      OR.some(
        (clause) =>
          clause.spaceId === row.spaceId ||
          (clause.allSpaces === true && row.allSpaces) ||
          row.availableIn.some((entry) => entry.spaceId === clause.availableIn?.some.spaceId),
      ))
  );
}

const ok = (data: unknown): McpOwnerCallOutcome => ({
  status: "ok",
  result: { content: [], structuredContent: { data } },
});
const refused = (reason: string): McpOwnerCallOutcome => ({
  status: "ok",
  result: { content: [], structuredContent: { failure: reason } },
});

/** Reads what the fake server answered: its data, its refusal, or how the call ended. */
function answer<T>(outcome: McpOwnerCallOutcome): ProfileResult<T> {
  if (outcome.status !== "ok") return { ok: false, failure: { reason: "transport", outcome } };
  const { data, failure } = outcome.result.structuredContent ?? {};
  if (failure) return { ok: false, failure: { reason: failure } as CalendarToolFailure };
  return { ok: true, data: data as T };
}

function fakeProfile(overrides: Partial<CalendarToolProfile> = {}): CalendarToolProfile {
  return {
    id: "fake-calendar",
    matches: () => true,
    supports: { recurrence: false, editOccurrence: false, removeSeries: false },
    listCalendars: async (call) => answer(await call("list_calendars", {})),
    listEvents: async (call, query) => answer(await call("list_events", query)),
    createEvent: async (call, query) => answer(await call("create_event", query)),
    updateEvent: async (call, query) => answer(await call("update_event", query)),
    removeEvent: async (call, query) => answer(await call("remove_event", query)),
    ...overrides,
  };
}

type Answer = (
  serverId: string,
  tool: string,
  args: Record<string, unknown>,
) => McpOwnerCallOutcome;

const calendarsOf = (...ids: string[]) =>
  ids.map((calendarId) => ({ calendarId, name: `Calendar ${calendarId}` }));
const events = (list: ProfileEvent[], extra: { truncated?: boolean; writable?: boolean } = {}) =>
  ok({ events: list, truncated: false, ...extra });
const timed = (start: string, end: string, timeZone = "UTC") =>
  ({ allDay: false, start, end, timeZone }) as const;
const meeting = (id: string, overrides: Partial<ProfileEvent> = {}): ProfileEvent => ({
  id,
  title: `Meeting ${id}`,
  timing: timed("2026-12-08T09:00:00.000Z", "2026-12-08T10:00:00.000Z"),
  ...overrides,
});

/** Answers every list with one calendar and no events unless a test says otherwise. */
const quiet: Answer = (_serverId, tool) =>
  tool === "list_calendars" ? ok(calendarsOf("work")) : events([]);

function setup(
  options: {
    rows?: Row[];
    profile?: CalendarToolProfile;
    respond?: Answer;
    oauth?: Record<string, McpOAuthSummary>;
    ownRows?: unknown[];
    /** The Space policy's allowed tools; every tool is allowed without it. */
    allowedTools?: string[];
    /** Whether the organization lets members connect MCP servers of their own. */
    personalMcp?: boolean;
  } = {},
) {
  const rows = options.rows ?? [server("server-1")];
  const profile = options.profile ?? fakeProfile();
  const respond = options.respond ?? quiet;
  const callForOwner = vi.fn(
    async (
      _owner: { spaceId: string; userId: string },
      call: { serverId: string; tool: string; args: Record<string, unknown> },
      _options: { timeoutMs: number },
    ) => respond(call.serverId, call.tool, call.args),
  );
  const probeContexts: Array<DbContext | undefined> = [];
  const probe = vi.fn(async (row: Row) => {
    probeContexts.push(currentDbContext());
    row.calendarProfile = profile.id;
    row.calendarProfileRevision = row.revision;
    return { status: "ok" as const };
  });
  const summaryFor = vi.fn(async (row: { id: string }) => options.oauth?.[row.id] ?? SIGNED_IN);
  const found = (where: Where) =>
    rows.filter((row) => matches(row, where, options.personalMcp ?? true));
  const mcpServer = {
    findMany: vi.fn(async ({ where }: { where: Where }) => found(where)),
    findFirst: vi.fn(async ({ where }: { where: Where }) => found(where)[0] ?? null),
  };
  const spacePolicy = {
    findUnique: async () =>
      options.allowedTools ? { restrictTools: true, allowedTools: options.allowedTools } : null,
  };
  const calendarEvent = { findMany: vi.fn(async () => options.ownRows ?? []) };
  const publishSpaceChange = vi.fn(async () => {});
  const calendar = new CalendarService({
    prisma: { calendarEvent, mcpServer, spacePolicy } as never,
    events: { publishSpaceChange },
    mcp: {
      connector: { callForOwner, probe } as never,
      oauth: { summaryFor } as never,
      profiles: [profile],
    },
  });
  const toolCalls = (tool: string) =>
    callForOwner.mock.calls.filter(([, call]) => call.tool === tool).map(([, call]) => call.args);
  return {
    calendar,
    callForOwner,
    probe,
    probeContexts,
    publishSpaceChange,
    summaryFor,
    toolCalls,
  };
}

const ref = (calendarId = "work", connectorId = "server-1") =>
  ({ source: "connector", connectorId, calendarId }) as const;

describe("connected calendar sources", () => {
  it("lists a known server's calendars after the own calendar, showing the first five at first", async () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    const { calendar } = setup({
      respond: () => ok(calendarsOf(...ids)),
      profile: fakeProfile({
        supports: { recurrence: true, editOccurrence: true, removeSeries: false },
      }),
    });
    const { sources } = await calendar.sources(actor);
    expect(sources[0]).toMatchObject({ source: "own" });
    expect(sources[1]).toEqual({
      source: "connector",
      connectorId: "server-1",
      name: "Server server-1",
      status: "ok",
      calendars: ids.map((calendarId, index) => ({
        ref: ref(calendarId),
        name: `Calendar ${calendarId}`,
        writable: null,
        defaultVisible: index < 5,
        supports: { recurrence: true, editOccurrence: true, removeSeries: false },
      })),
    });
  });

  it("never shows another member's server in the same Space", async () => {
    const { calendar, callForOwner } = setup({
      rows: [server("theirs", { userId: "user-2" })],
    });
    expect((await calendar.sources(actor)).sources).toEqual([
      expect.objectContaining({ source: "own" }),
    ]);
    expect(callForOwner).not.toHaveBeenCalled();
  });

  it("shows only the servers the Space's policy allows", async () => {
    const { calendar, callForOwner } = setup({
      rows: [server("server-1"), server("server-2")],
      allowedTools: ["mcp:server-2"],
    });
    const { sources } = await calendar.sources(actor);
    expect(sources.slice(1)).toEqual([expect.objectContaining({ connectorId: "server-2" })]);
    expect(callForOwner.mock.calls.map(([, call]) => call.serverId)).toEqual(["server-2"]);
  });

  it("shows no server of the member's own where the organization turned those off", async () => {
    const { calendar, callForOwner } = setup({ personalMcp: false });
    const { sources } = await calendar.sources(actor);
    expect(sources).toHaveLength(1);
    expect(callForOwner).not.toHaveBeenCalled();
  });

  it("checks a server at an old revision once, in the member's tenant, and signals once it serves calendars", async () => {
    const { calendar, probe, probeContexts, publishSpaceChange } = setup({
      rows: [server("server-1", { calendarProfile: null, calendarProfileRevision: 1 })],
    });
    expect((await calendar.sources(actor)).sources).toHaveLength(1);
    await calendar.sources(actor);
    await vi.waitFor(() =>
      expect(publishSpaceChange).toHaveBeenCalledWith(
        calendarChangesScope(actor.spaceId, actor.userId),
        "calendar",
      ),
    );
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probeContexts).toEqual([{ kind: "tenant", ...actor }]);
    expect((await calendar.sources(actor)).sources).toHaveLength(2);
  });

  it("never starts a local server's process to check it", async () => {
    const { calendar, probe, summaryFor } = setup({
      rows: [server("local", { transport: "stdio", calendarProfileRevision: null })],
    });
    await calendar.sources(actor);
    await flush();
    expect(summaryFor).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not check a server still waiting for its first sign-in", async () => {
    const { calendar, probe, summaryFor } = setup({
      rows: [server("server-1", { calendarProfileRevision: null })],
      oauth: { "server-1": { ...SIGNED_IN, status: "none", clientId: "client-1" } },
    });
    await calendar.sources(actor);
    await vi.waitFor(() => expect(summaryFor).toHaveBeenCalled());
    await flush();
    expect(probe).not.toHaveBeenCalled();
  });

  it("says a server needs a new sign-in without calling it", async () => {
    const { calendar, callForOwner } = setup({
      oauth: { "server-1": { ...SIGNED_IN, status: "reconnect" } },
    });
    expect((await calendar.sources(actor)).sources[1]).toMatchObject({
      status: "needs_sign_in",
      calendars: [],
    });
    expect(callForOwner).not.toHaveBeenCalled();
  });

  it("gives a source whose list fails no calendars, and keeps no list from it", async () => {
    let up = false;
    const { calendar, toolCalls } = setup({
      respond: () => (up ? ok(calendarsOf("work")) : { status: "unreachable", message: "down" }),
    });
    expect((await calendar.sources(actor)).sources[1]).toMatchObject({
      status: "not_working",
      calendars: [],
    });
    up = true;
    expect((await calendar.sources(actor)).sources[1]).toMatchObject({ status: "ok" });
    expect(toolCalls("list_calendars")).toHaveLength(2);
  });

  it("keeps a server's calendar list until a refresh", async () => {
    const { calendar, toolCalls } = setup();
    await calendar.sources(actor);
    await calendar.sources(actor);
    expect(toolCalls("list_calendars")).toHaveLength(1);
    await calendar.sources(actor, { refresh: true });
    expect(toolCalls("list_calendars")).toHaveLength(2);
  });

  it("reads a server's calendar list again after a change through the page", async () => {
    const { calendar, toolCalls } = setup({
      respond: (_id, tool) => (tool === "create_event" ? ok(meeting("new")) : quiet(_id, tool, {})),
    });
    await calendar.sources(actor);
    await calendar.createEvent(actor, {
      calendar: ref(),
      event: { title: "New", timing: meeting("new").timing },
      clientNonce: "nonce-1",
    });
    await calendar.sources(actor);
    expect(toolCalls("list_calendars")).toHaveLength(2);
  });
});

describe("connected calendar events", () => {
  const ownRow = {
    id: "own-1",
    title: "Own",
    location: null,
    notes: null,
    allDay: true,
    startDate: new Date("2026-12-08"),
    endDate: new Date("2026-12-09"),
    startAt: null,
    endAt: null,
    timeZone: null,
  };

  it("still loads the own events and another source while one source needs a sign-in", async () => {
    const { calendar } = setup({
      rows: [server("signed-out"), server("working")],
      ownRows: [ownRow],
      respond: (serverId, tool) => {
        if (tool === "list_calendars") return ok(calendarsOf("work"));
        return serverId === "signed-out"
          ? { status: "needs_sign_in", httpStatus: 401, message: "refused" }
          : events([meeting("m1")]);
      },
    });
    const read = await calendar.events(actor, week);
    expect(read.events.map((event) => event.ref.eventId)).toEqual(["own-1", "m1"]);
    expect(read.sources).toEqual([
      { connectorId: "signed-out", status: "needs_sign_in", truncated: false, calendars: [] },
      { connectorId: "working", status: "ok", truncated: false, calendars: [] },
    ]);
  });

  it("cuts text to the contract's limits and reads an unknown zone in the reader's", async () => {
    const { calendar } = setup({
      respond: () =>
        events([
          meeting("long", {
            title: "t".repeat(400),
            location: "l".repeat(600),
            notes: "n".repeat(9_000),
            timing: timed("2026-12-08T09:00:00.000Z", "2026-12-08T10:00:00.000Z", "Mars/Olympus"),
          }),
        ]),
    });
    const [event] = (
      await calendar.events(actor, { ...week, timeZone: "Europe/Berlin", calendars: [ref()] })
    ).events;
    expect(event).toMatchObject({
      title: "t".repeat(300),
      location: "l".repeat(500),
      notes: "n".repeat(8_000),
      timing: { timeZone: "Europe/Berlin" },
    });
  });

  it("skips an event the contract cannot carry and keeps the rest", async () => {
    const { calendar } = setup({
      respond: () =>
        events([
          meeting("x".repeat(600)),
          meeting("bad-time", { timing: timed("not a time", "2026-12-08T10:00:00.000Z") }),
          meeting("fine"),
        ]),
    });
    const read = await calendar.events(actor, { ...week, calendars: [ref()] });
    expect(read.events.map((event) => event.ref.eventId)).toEqual(["fine"]);
    expect(read.sources[0]?.status).toBe("ok");
  });

  it("carries an occurrence's ids, editable only where the profile changes one occurrence", async () => {
    const occurrence = { seriesId: "series-1", start: "2026-12-08T09:00:00.000Z" };
    const read = async (editOccurrence: boolean) => {
      const { calendar } = setup({
        profile: fakeProfile({
          supports: { recurrence: true, editOccurrence, removeSeries: false },
        }),
        respond: () => events([meeting("instance-1", { occurrence })], { writable: true }),
      });
      return (await calendar.events(actor, { ...week, calendars: [ref()] })).events[0];
    };
    expect(await read(false)).toMatchObject({
      ref: { calendar: ref(), eventId: "instance-1", occurrenceStart: occurrence.start },
      occurrence,
      editable: false,
    });
    expect((await read(true))?.editable).toBe(true);
  });

  it("passes on what a read learned about truncation and writing", async () => {
    const { calendar } = setup({
      respond: () => events([meeting("m1")], { truncated: true, writable: true }),
    });
    const read = await calendar.events(actor, { ...week, calendars: [ref()] });
    expect(read.sources).toEqual([
      {
        connectorId: "server-1",
        status: "ok",
        truncated: true,
        calendars: [{ calendarId: "work", writable: true }],
      },
    ]);
    expect(read.events[0]?.editable).toBe(true);
  });

  it("splits a window longer than the server reads at once, and shows an event in both parts once", async () => {
    const { calendar, toolCalls } = setup({
      profile: fakeProfile({ maxWindowDays: 30 }),
      respond: () =>
        events([
          meeting("crossing", {
            timing: timed("2027-01-05T22:00:00.000Z", "2027-01-06T02:00:00.000Z"),
          }),
        ]),
    });
    const read = await calendar.events(actor, {
      from: "2026-12-07",
      to: "2027-01-18",
      timeZone: "UTC",
      calendars: [ref()],
    });
    expect(toolCalls("list_events")).toEqual([
      {
        calendarId: "work",
        from: "2026-12-07T00:00:00.000Z",
        to: "2027-01-06T00:00:00.000Z",
        timeZone: "UTC",
      },
      {
        calendarId: "work",
        from: "2027-01-06T00:00:00.000Z",
        to: "2027-01-18T00:00:00.000Z",
        timeZone: "UTC",
      },
    ]);
    expect(read.events.map((event) => event.ref.eventId)).toEqual(["crossing"]);
  });

  it("reads only the calendars shown at first when none are asked for", async () => {
    const { calendar, toolCalls } = setup({
      respond: (_id, tool) =>
        tool === "list_calendars" ? ok(calendarsOf("a", "b", "c", "d", "e", "f", "g")) : events([]),
    });
    await calendar.events(actor, week);
    expect(toolCalls("list_events").map((args) => args.calendarId)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  it("stops calling a server once a read's call to it fails", async () => {
    const { calendar, toolCalls } = setup({
      respond: (_id, tool) =>
        tool === "list_calendars"
          ? ok(calendarsOf("a", "b", "c", "d", "e"))
          : { status: "unreachable", message: "down" },
    });
    const read = await calendar.events(actor, week);
    expect(read.sources[0]?.status).toBe("not_working");
    expect(toolCalls("list_events").length).toBeLessThan(5);
  });
});

describe("changes to connected calendars", () => {
  const draft = { title: "Lunch", timing: timed("2026-12-09T12:00:00Z", "2026-12-09T13:00:00Z") };

  it("signals the member after a change through the page", async () => {
    const { calendar, publishSpaceChange, toolCalls } = setup({
      respond: () => ok(meeting("new", { title: "Lunch", timing: draft.timing })),
    });
    const created = await calendar.createEvent(actor, {
      calendar: ref(),
      event: draft,
      clientNonce: "nonce-1",
    });
    expect(created).toEqual({
      ref: { calendar: ref(), eventId: "new" },
      title: "Lunch",
      timing: draft.timing,
      editable: true,
    });
    expect(toolCalls("create_event")).toEqual([
      { calendarId: "work", event: draft, idempotencyKey: "nonce-1" },
    ]);
    expect(publishSpaceChange).toHaveBeenCalledWith(
      calendarChangesScope(actor.spaceId, actor.userId),
      "calendar",
    );
  });

  it.each<[string, McpOwnerCallOutcome, { kind: string; code: string }]>([
    [
      "refused by the server",
      refused("forbidden"),
      { kind: "FORBIDDEN", code: "calendar_access_refused" },
    ],
    [
      "turned away for a sign-in",
      { status: "needs_sign_in", httpStatus: 403, message: "no" },
      { kind: "FORBIDDEN", code: "calendar_access_refused" },
    ],
    ["read-only", refused("read_only"), { kind: "FORBIDDEN", code: "calendar_read_only" }],
    [
      "sent without an answer",
      { status: "uncertain", message: "cut off" },
      { kind: "SERVICE_UNAVAILABLE", code: "calendar_write_uncertain" },
    ],
    ["gone", refused("not_found"), { kind: "NOT_FOUND", code: "NOT_FOUND" }],
    ["unsupported", refused("unsupported"), { kind: "BAD_REQUEST", code: "calendar_unsupported" }],
    ["invalid", refused("invalid"), { kind: "BAD_REQUEST", code: "calendar_invalid_change" }],
    [
      "failed on the server",
      refused("failed"),
      { kind: "SERVICE_UNAVAILABLE", code: "calendar_unavailable" },
    ],
    [
      "unreachable",
      { status: "unreachable", message: "down" },
      { kind: "SERVICE_UNAVAILABLE", code: "calendar_unavailable" },
    ],
    ["removed meanwhile", { status: "missing" }, { kind: "NOT_FOUND", code: "NOT_FOUND" }],
  ])("refuses an update the server %s with a stable code", async (_case, outcome, error) => {
    const { calendar, publishSpaceChange } = setup({ respond: () => outcome });
    await expect(
      calendar.updateEvent(actor, {
        ref: { calendar: ref(), eventId: "event-1" },
        scope: "this",
        changes: { title: "Moved" },
      }),
    ).rejects.toMatchObject(error);
    expect(publishSpaceChange).not.toHaveBeenCalled();
  });

  it("sends a create whose answer never came only once", async () => {
    const { calendar, toolCalls } = setup({
      respond: () => ({ status: "uncertain", message: "cut off" }),
    });
    await expect(
      calendar.createEvent(actor, { calendar: ref(), event: draft, clientNonce: "nonce-1" }),
    ).rejects.toMatchObject({ code: "calendar_write_uncertain" });
    expect(toolCalls("create_event")).toHaveLength(1);
  });

  it("counts removing an event that is already gone as done", async () => {
    const { calendar, publishSpaceChange } = setup({ respond: () => refused("not_found") });
    await expect(
      calendar.removeEvent(actor, {
        ref: { calendar: ref(), eventId: "event-1" },
        scope: "this",
      }),
    ).resolves.toEqual({ ok: true });
    expect(publishSpaceChange).toHaveBeenCalledTimes(1);
  });

  it("finds no calendar on a server that is not the member's", async () => {
    const { calendar, callForOwner } = setup({
      rows: [server("theirs", { userId: "user-2" })],
    });
    await expect(
      calendar.createEvent(actor, {
        calendar: ref("work", "theirs"),
        event: draft,
        clientNonce: "nonce-1",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    expect(callForOwner).not.toHaveBeenCalled();
  });

  it("refuses a whole series, and one occurrence unless the profile changes one", async () => {
    const { calendar, callForOwner } = setup({
      profile: fakeProfile({
        supports: { recurrence: true, editOccurrence: false, removeSeries: false },
      }),
    });
    const occurrence = {
      calendar: ref(),
      eventId: "instance-1",
      occurrenceStart: "2026-12-08T09:00:00.000Z",
    };
    const refusals = [
      () =>
        calendar.updateEvent(actor, {
          ref: { calendar: ref(), eventId: "series-1" },
          scope: "series",
          changes: { title: "Moved" },
        }),
      () =>
        calendar.updateEvent(actor, { ref: occurrence, scope: "this", changes: { title: "x" } }),
      () => calendar.removeEvent(actor, { ref: occurrence, scope: "this" }),
      () =>
        calendar.removeEvent(actor, {
          ref: { calendar: ref(), eventId: "series-1" },
          scope: "series",
        }),
    ];
    for (const refusal of refusals)
      await expect(refusal()).rejects.toMatchObject({ code: "calendar_unsupported" });
    expect(callForOwner).not.toHaveBeenCalled();
  });

  it("removes a whole series named by its own id where the profile can", async () => {
    const { calendar, toolCalls } = setup({
      profile: fakeProfile({
        supports: { recurrence: true, editOccurrence: true, removeSeries: true },
      }),
      respond: () => ok(undefined),
    });
    await expect(
      calendar.removeEvent(actor, {
        ref: { calendar: ref(), eventId: "instance-1", occurrenceStart: "2026-12-08T09:00:00Z" },
        scope: "series",
      }),
    ).rejects.toMatchObject({ code: "calendar_unsupported" });
    await calendar.removeEvent(actor, {
      ref: { calendar: ref(), eventId: "series-1" },
      scope: "series",
    });
    expect(toolCalls("remove_event")).toEqual([{ calendarId: "work", eventId: "series-1" }]);
  });
});
