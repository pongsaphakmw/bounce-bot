import { randomUUID } from "node:crypto";
import type {
  CalendarToolCall,
  CalendarToolFailure,
  CalendarToolProfile,
  McpOwnerCallOutcome,
  ProfileEvent,
  ProfileResult,
} from "@rakazo/adapter-kit";
import type {
  AppCalendarRef,
  AppCalendarSource,
  AppEventDraft,
  AppEventRef,
  CalendarEventsOutput,
  CalendarSourceStatus,
  CreateCalendarEventInput,
  RemoveCalendarEventInput,
  UpdateCalendarEventInput,
} from "@rakazo/contracts";
import {
  AppCalendarEvent,
  CALENDAR_LOCATION_MAX_LENGTH,
  CALENDAR_NOTES_MAX_LENGTH,
  CALENDAR_TITLE_MAX_LENGTH,
  isValidTimeZone,
  mcpServerConnection,
  sliceGraphemes,
} from "@rakazo/contracts";
import { ClientError, mapConcurrent, truncatePlainText } from "@rakazo/core";
import type { CalendarOwner, McpServer, PrismaClient } from "@rakazo/db";
import { ownMcpServerIn, runAsTenant } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { McpConnector } from "../mcp/mcp-connector.js";
import { mcpServerHealthDto, mcpServerOAuthStatus } from "../mcp/mcp-server-health.js";
import type { McpOAuthBroker, McpOAuthSummary } from "../mcp/oauth/mcp-oauth.js";
import { CalendarUnsupportedError, ConnectedCalendarError } from "./calendar-errors.js";
import { CALENDAR_PROFILES, calendarProfileById } from "./calendar-profiles.js";
import type { CalendarWindow } from "./calendar-window.js";
import { inCalendarWindow, splitCalendarWindow } from "./calendar-window.js";

/** A cold session connects before it calls, so each call has room for both. */
const TOOL_TIMEOUT_MS = 15_000;
/**
 * Calendars shown before the member picks: each one costs at least a request per page open, from
 * a daily quota the whole deployment may share, and a server can list every calendar subscribed.
 */
const DEFAULT_VISIBLE_CALENDARS = 5;
const CALENDAR_LIST_TTL_MS = 10 * 60_000;
const CHECK_INTERVAL_MS = 10 * 60_000;
const READS_PER_SERVER = 3;
const MAX_CALENDARS = 200;
const MAX_KEY_LENGTH = 512;
const MAX_NAME_LENGTH = 512;
/** `callForOwner` reads an aborted signal as a cancel; its own deadline is `timeoutMs`. */
const NOT_CANCELLED = new AbortController().signal;

type ConnectorRef = Extract<AppCalendarRef, { source: "connector" }>;
type ListedCalendar = { calendarId: string; name: string };
type KnownServer = { row: McpServer; profile: CalendarToolProfile };
type ReadStatus = Exclude<CalendarSourceStatus, "checking">;
type Listed =
  | { status: "ok"; calendars: ListedCalendar[] }
  | { status: "needs_sign_in" | "not_working" };
type SourceRead = Omit<CalendarEventsOutput["sources"][number], "connectorId" | "status"> & {
  status: ReadStatus;
  events: AppCalendarEvent[];
};

export interface ConnectedCalendarDeps {
  prisma: Pick<PrismaClient, "mcpServer" | "spacePolicy">;
  connector: Pick<McpConnector, "callForOwner" | "probe">;
  oauth: Pick<McpOAuthBroker, "summaryFor">;
  /** The kinds of calendar server known: this deployment's own unless a test brings its own. */
  profiles?: readonly CalendarToolProfile[];
}

/**
 * Calendars the member's own MCP servers serve. Events are read live on every request: the API
 * runs as several instances, so a cached read could miss a change made through another one.
 * Only each server's list of calendars is kept, in this process, for a few minutes.
 */
export class ConnectedCalendars {
  private readonly lists = new Map<
    string,
    { revision: number; at: number; calendars: ListedCalendar[] }
  >();
  private readonly checked = new Map<string, number>();
  private readonly profiles: readonly CalendarToolProfile[];

  constructor(
    private readonly deps: ConnectedCalendarDeps,
    private readonly changed: (actor: CalendarOwner) => Promise<void>,
  ) {
    this.profiles = deps.profiles ?? CALENDAR_PROFILES;
  }

  /** One source per server known to serve calendars. A server not checked yet is checked in the background. */
  async sources(actor: CalendarOwner, refresh: boolean): Promise<AppCalendarSource[]> {
    const known: KnownServer[] = [];
    for (const row of await this.servers(actor)) {
      const profile = this.profileOf(row);
      if (profile) known.push({ row, profile });
      else if (row.calendarProfileRevision !== row.revision) this.checkInBackground(actor, row);
    }
    return Promise.all(known.map((server) => this.source(actor, server, refresh)));
  }

  /** Events of the calendars asked for, or of each source's default ones, with how each source read. */
  async events(
    actor: CalendarOwner,
    window: CalendarWindow,
    timeZone: string,
    requested: readonly AppCalendarRef[] | undefined,
  ): Promise<Pick<CalendarEventsOutput, "events" | "sources">> {
    const wanted = requested && calendarIdsByServer(requested);
    if (wanted?.size === 0) return { events: [], sources: [] };
    const servers = (await this.servers(actor)).flatMap((row) => {
      const profile = this.profileOf(row);
      return profile && (!wanted || wanted.has(row.id)) ? [{ row, profile }] : [];
    });
    const reads = await Promise.all(
      servers.map(async (server) => {
        const { events, ...read } = await this.readSource(
          actor,
          server,
          window,
          timeZone,
          wanted?.get(server.row.id),
        );
        return { events, source: { connectorId: server.row.id, ...read } };
      }),
    );
    return {
      events: reads.flatMap((read) => read.events),
      sources: reads.map((read) => read.source),
    };
  }

  async createEvent(
    actor: CalendarOwner,
    calendar: ConnectorRef,
    input: CreateCalendarEventInput,
  ): Promise<AppCalendarEvent> {
    const server = await this.target(actor, calendar);
    const event = await this.write(actor, server, (call) =>
      server.profile.createEvent(call, {
        calendarId: calendar.calendarId,
        event: input.event,
        idempotencyKey: input.clientNonce,
      }),
    );
    return writtenEvent(event, server, calendar, input.event.timing);
  }

  /** Changes the one event the ref names; for an occurrence, that is the occurrence's own id. */
  async updateEvent(
    actor: CalendarOwner,
    calendar: ConnectorRef,
    input: UpdateCalendarEventInput,
  ): Promise<AppCalendarEvent> {
    if (input.scope === "series")
      throw new CalendarUnsupportedError(
        "A whole series in a connected calendar cannot be changed.",
      );
    const server = await this.target(actor, calendar);
    assertOccurrenceChangeable(input.ref, server.profile);
    const event = await this.write(actor, server, (call) =>
      server.profile.updateEvent(call, {
        calendarId: calendar.calendarId,
        eventId: input.ref.eventId,
        changes: input.changes,
      }),
    );
    return writtenEvent(event, server, calendar, input.changes.timing);
  }

  /**
   * A whole series is named by the series' own id as the ref's `eventId` (an occurrence's
   * `occurrence.seriesId`) with no `occurrenceStart`, since a ref carries no other place for it.
   * An event that is already gone counts as removed.
   */
  async removeEvent(
    actor: CalendarOwner,
    calendar: ConnectorRef,
    input: RemoveCalendarEventInput,
  ): Promise<{ ok: true }> {
    const server = await this.target(actor, calendar);
    if (input.scope === "series") {
      if (!server.profile.supports.removeSeries)
        throw new CalendarUnsupportedError("A whole series in this calendar cannot be removed.");
      if (input.ref.occurrenceStart !== undefined)
        throw new CalendarUnsupportedError("Name the series itself to remove all of it.");
    } else assertOccurrenceChangeable(input.ref, server.profile);
    await this.write(
      actor,
      server,
      (call) =>
        server.profile.removeEvent(call, {
          calendarId: calendar.calendarId,
          eventId: input.ref.eventId,
        }),
      { goneIsDone: true },
    );
    return { ok: true };
  }

  private async servers(actor: CalendarOwner): Promise<McpServer[]> {
    return this.deps.prisma.mcpServer.findMany({
      // The table's tenant policy checks only the Space: this filter is what keeps it to the member.
      where: await ownMcpServerIn(this.deps.prisma, actor),
      orderBy: [{ name: "asc" }, { createdAt: "asc" }],
    });
  }

  /** Known only while the match was made for the server's current settings. */
  private profileOf(row: McpServer): CalendarToolProfile | undefined {
    if (row.calendarProfileRevision !== row.revision || !row.calendarProfile) return undefined;
    return calendarProfileById(row.calendarProfile, this.profiles);
  }

  private async target(actor: CalendarOwner, calendar: ConnectorRef): Promise<KnownServer> {
    const row = await this.deps.prisma.mcpServer.findFirst({
      where: { id: calendar.connectorId, ...(await ownMcpServerIn(this.deps.prisma, actor)) },
    });
    const profile = row ? this.profileOf(row) : undefined;
    if (!row || !profile) throw calendarGone();
    return { row, profile };
  }

  private async source(
    actor: CalendarOwner,
    server: KnownServer,
    refresh: boolean,
  ): Promise<AppCalendarSource> {
    const { row, profile } = server;
    const listed = await this.settle(row, () => this.calendarList(actor, server, refresh), {
      status: "not_working",
    });
    const source = {
      source: "connector" as const,
      connectorId: row.id,
      name: sliceGraphemes(row.name, MAX_NAME_LENGTH),
    };
    if (listed.status !== "ok") return { ...source, status: listed.status, calendars: [] };
    return {
      ...source,
      status: "ok",
      calendars: listed.calendars.map((calendar, index) => ({
        ref: { source: "connector", connectorId: row.id, calendarId: calendar.calendarId },
        name: calendar.name,
        writable: null,
        defaultVisible: index < DEFAULT_VISIBLE_CALENDARS,
        supports: profile.supports,
      })),
    };
  }

  /** The server's calendars, or why it cannot list them. A known sign-in problem costs no call. */
  private async calendarList(
    actor: CalendarOwner,
    { row, profile }: KnownServer,
    refresh: boolean,
  ): Promise<Listed> {
    if (signInNeeded(row, await this.deps.oauth.summaryFor(row, actor)))
      return { status: "needs_sign_in" };
    const key = listKey(actor, row.id);
    const cached = this.lists.get(key);
    if (refresh) this.lists.delete(key);
    else if (cached?.revision === row.revision && Date.now() - cached.at < CALENDAR_LIST_TTL_MS)
      return { status: "ok", calendars: cached.calendars };
    const result = await profile.listCalendars(this.caller(actor, row.id));
    if (!result.ok) return { status: this.readFailed(row, result.failure) };
    const calendars = result.data
      .filter((calendar) => isKey(calendar.calendarId))
      .slice(0, MAX_CALENDARS)
      .map((calendar) => ({
        calendarId: calendar.calendarId,
        name: sliceGraphemes(calendar.name, MAX_NAME_LENGTH),
      }));
    const now = Date.now();
    for (const [stale, entry] of this.lists)
      if (now - entry.at >= CALENDAR_LIST_TTL_MS) this.lists.delete(stale);
    this.lists.set(key, { revision: row.revision, at: now, calendars });
    return { status: "ok", calendars };
  }

  private async readSource(
    actor: CalendarOwner,
    server: KnownServer,
    window: CalendarWindow,
    timeZone: string,
    calendarIds: string[] | undefined,
  ): Promise<SourceRead> {
    const failed = (status: ReadStatus): SourceRead => ({
      status,
      truncated: false,
      calendars: [],
      events: [],
    });
    return this.settle(
      server.row,
      async () => {
        let ids = calendarIds;
        if (!ids) {
          const listed = await this.calendarList(actor, server, false);
          if (listed.status !== "ok") return failed(listed.status);
          ids = listed.calendars
            .slice(0, DEFAULT_VISIBLE_CALENDARS)
            .map((calendar) => calendar.calendarId);
        } else if (signInNeeded(server.row, await this.deps.oauth.summaryFor(server.row, actor)))
          return failed("needs_sign_in");
        return this.readCalendars(actor, server, ids, window, timeZone);
      },
      failed("not_working"),
    );
  }

  private async readCalendars(
    actor: CalendarOwner,
    { row, profile }: KnownServer,
    calendarIds: string[],
    window: CalendarWindow,
    timeZone: string,
  ): Promise<SourceRead> {
    const call = this.readCaller(actor, row.id);
    const parts = splitCalendarWindow(window, timeZone, profile.maxWindowDays);
    const reads = calendarIds.flatMap((calendarId) => parts.map((part) => ({ calendarId, part })));
    const results = await mapConcurrent(reads, READS_PER_SERVER, ({ calendarId, part }) =>
      profile.listEvents(call, {
        calendarId,
        from: part.start.toISOString(),
        to: part.end.toISOString(),
        timeZone,
      }),
    );
    let failure: CalendarToolFailure | undefined;
    let truncated = false;
    const calendars = new Map<string, { writable?: boolean; events: Map<string, ProfileEvent> }>();
    for (const [index, result] of results.entries()) {
      if (!result.ok) {
        failure = worseFailure(failure, result.failure);
        continue;
      }
      const { calendarId } = reads[index]!;
      const calendar = calendars.get(calendarId) ?? { events: new Map<string, ProfileEvent>() };
      calendars.set(calendarId, calendar);
      calendar.writable ??= result.data.writable;
      truncated ||= result.data.truncated;
      // An event that crosses from one part of a split window into the next comes back twice.
      for (const event of result.data.events)
        if (!calendar.events.has(event.id)) calendar.events.set(event.id, event);
    }
    const events: AppCalendarEvent[] = [];
    let skipped = 0;
    for (const [calendarId, calendar] of calendars) {
      for (const event of calendar.events.values()) {
        const shown = connectorEvent(event, {
          calendar: { source: "connector", connectorId: row.id, calendarId },
          writable: calendar.writable === true,
          editOccurrence: profile.supports.editOccurrence,
          timeZone,
        });
        if (!shown) skipped += 1;
        else if (inCalendarWindow(shown.timing, window)) events.push(shown);
      }
    }
    if (skipped > 0)
      getLogger().warn("connected calendar events skipped", {
        "mcp.server.id": row.id,
        "calendar.events.skipped": skipped,
      });
    return {
      status: failure ? this.readFailed(row, failure) : "ok",
      truncated,
      calendars: [...calendars].flatMap(([calendarId, { writable }]) =>
        writable === undefined ? [] : [{ calendarId, writable }],
      ),
      events,
    };
  }

  /** One server's trouble never fails the read of the others or of the member's own events. */
  private async settle<T>(row: McpServer, read: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await read();
    } catch (error) {
      // What the error says can quote the server, so only its kind is logged.
      getLogger().error("connected calendar read failed", {
        "mcp.server.id": row.id,
        "error.type": error instanceof Error ? error.name : typeof error,
      });
      return fallback;
    }
  }

  private readFailed(
    row: McpServer,
    failure: CalendarToolFailure,
  ): "needs_sign_in" | "not_working" {
    const status =
      failure.reason === "forbidden" ||
      (failure.reason === "transport" && failure.outcome.status === "needs_sign_in")
        ? "needs_sign_in"
        : "not_working";
    getLogger().warn("connected calendar read refused", {
      "mcp.server.id": row.id,
      "calendar.status": status,
      ...failureBindings(failure),
    });
    return status;
  }

  /** Never retried, even when the server could not be reached: that does not prove nothing ran. */
  private async write<T>(
    actor: CalendarOwner,
    { row }: KnownServer,
    change: (call: CalendarToolCall) => Promise<ProfileResult<T>>,
    options: { goneIsDone?: boolean } = {},
  ): Promise<T | undefined> {
    const result = await change(this.caller(actor, row.id)).finally(() =>
      this.lists.delete(listKey(actor, row.id)),
    );
    if (result.ok || (options.goneIsDone && result.failure.reason === "not_found")) {
      await this.changed(actor);
      return result.ok ? result.data : undefined;
    }
    getLogger().warn("connected calendar write refused", {
      "mcp.server.id": row.id,
      ...failureBindings(result.failure),
    });
    throw writeError(result.failure);
  }

  /**
   * At most once per server revision per process every few minutes, never for a local process.
   * Losing a check costs only another one on a later page open, so nothing queues it.
   */
  private checkInBackground(actor: CalendarOwner, row: McpServer) {
    if (row.transport === "stdio") return;
    const now = Date.now();
    for (const [key, at] of this.checked)
      if (now - at >= CHECK_INTERVAL_MS) this.checked.delete(key);
    const key = `${row.id} ${row.revision}`;
    if (this.checked.has(key)) return;
    this.checked.set(key, now);
    // Runs on after the response, so it names its own database context rather than borrow one.
    void bestEffort(
      "calendar server check",
      runAsTenant(actor, () => this.check(actor, row)),
    );
  }

  /** The Settings check, whose tool list records whether the server serves calendars. */
  private async check(actor: CalendarOwner, row: McpServer) {
    const oauth = await this.deps.oauth.summaryFor(row, actor);
    // A server waiting for its first grant would fail the check and show that failure in Settings.
    if (signInNeeded(row, oauth) || (oauth.clientId !== null && oauth.status !== "connected"))
      return;
    await this.deps.connector.probe(row, { spaceId: actor.spaceId, userId: actor.userId });
    const checked = await this.deps.prisma.mcpServer.findFirst({
      where: { id: row.id, ...(await ownMcpServerIn(this.deps.prisma, actor)) },
    });
    if (checked && this.profileOf(checked)) await this.changed(actor);
  }

  private caller(actor: CalendarOwner, serverId: string): CalendarToolCall {
    return (tool, args) =>
      this.deps.connector.callForOwner(
        { spaceId: actor.spaceId, userId: actor.userId },
        { serverId, tool, args },
        {
          signal: NOT_CANCELLED,
          timeoutMs: TOOL_TIMEOUT_MS,
          operationId: `calendar-${randomUUID()}`,
        },
      );
  }

  /** Once a read's call fails, its later calls are not sent: a server that is down costs one deadline. */
  private readCaller(actor: CalendarOwner, serverId: string): CalendarToolCall {
    const call = this.caller(actor, serverId);
    let failed: McpOwnerCallOutcome | undefined;
    return async (tool, args) => {
      if (failed) return failed;
      const outcome = await call(tool, args);
      if (outcome.status !== "ok") failed = outcome;
      return outcome;
    };
  }
}

/** Whether only the member can make the server answer again: sign in, or set up its client first. */
function signInNeeded(row: McpServer, oauth: McpOAuthSummary): boolean {
  const state = mcpServerConnection({
    enabled: row.enabled,
    health: mcpServerHealthDto(row),
    oauthClientId: oauth.clientId,
    oauthStatus: mcpServerOAuthStatus(row, oauth),
  });
  return state === "needs_sign_in" || state === "needs_client";
}

function listKey(actor: CalendarOwner, serverId: string): string {
  return `${actor.userId} ${actor.spaceId} ${serverId}`;
}

function isKey(value: string): boolean {
  return value.length > 0 && value.length <= MAX_KEY_LENGTH;
}

function calendarIdsByServer(refs: readonly AppCalendarRef[]): Map<string, string[]> {
  const ids = new Map<string, string[]>();
  for (const ref of refs) {
    if (ref.source !== "connector") continue;
    const calendars = ids.get(ref.connectorId) ?? [];
    if (!calendars.includes(ref.calendarId)) calendars.push(ref.calendarId);
    ids.set(ref.connectorId, calendars);
  }
  return ids;
}

/** A sign-in the member can give outranks a failure they can only wait out. */
function worseFailure(
  known: CalendarToolFailure | undefined,
  next: CalendarToolFailure,
): CalendarToolFailure {
  const signIn = (failure: CalendarToolFailure) =>
    failure.reason === "forbidden" ||
    (failure.reason === "transport" && failure.outcome.status === "needs_sign_in");
  return known && (signIn(known) || !signIn(next)) ? known : next;
}

function failureBindings(failure: CalendarToolFailure) {
  if (failure.reason !== "transport") return { "calendar.failure": failure.reason };
  const { outcome } = failure;
  return {
    "calendar.failure": outcome.status,
    "http.status": outcome.status === "needs_sign_in" ? outcome.httpStatus : undefined,
  };
}

/** A server's event as the page shows it, or nothing when it cannot be shown as the contract asks. */
function connectorEvent(
  event: ProfileEvent,
  place: { calendar: ConnectorRef; writable: boolean; editOccurrence: boolean; timeZone: string },
): AppCalendarEvent | undefined {
  const { occurrence, timing } = event;
  const parsed = AppCalendarEvent.safeParse({
    ref: {
      calendar: place.calendar,
      eventId: event.id,
      ...(occurrence ? { occurrenceStart: occurrence.start } : {}),
    },
    title: sliceGraphemes(event.title, CALENDAR_TITLE_MAX_LENGTH),
    timing:
      !timing.allDay && !isValidTimeZone(timing.timeZone)
        ? { ...timing, timeZone: place.timeZone }
        : timing,
    ...(event.location
      ? { location: sliceGraphemes(event.location, CALENDAR_LOCATION_MAX_LENGTH) }
      : {}),
    ...(event.notes ? { notes: truncatePlainText(event.notes, CALENDAR_NOTES_MAX_LENGTH) } : {}),
    ...(occurrence ? { occurrence } : {}),
    editable: place.writable && (!occurrence || place.editOccurrence),
  });
  return parsed.success ? parsed.data : undefined;
}

/** The event a write returned. One the page cannot show may still have been saved, so it is not a plain failure. */
function writtenEvent(
  event: ProfileEvent | undefined,
  { profile }: KnownServer,
  calendar: ConnectorRef,
  timing: AppEventDraft["timing"] | undefined,
): AppCalendarEvent {
  const shown =
    event &&
    connectorEvent(event, {
      calendar,
      writable: true,
      editOccurrence: profile.supports.editOccurrence,
      timeZone: timing && !timing.allDay ? timing.timeZone : "UTC",
    });
  if (!shown) throw writeUncertain();
  return shown;
}

/**
 * The client tells the service an event is an occurrence by echoing the `occurrenceStart` the
 * read set on its ref; a profile that cannot change one occurrence refuses it.
 */
function assertOccurrenceChangeable(ref: AppEventRef, profile: CalendarToolProfile) {
  if (ref.occurrenceStart !== undefined && !profile.supports.editOccurrence)
    throw new CalendarUnsupportedError(
      "One occurrence of a series in this calendar cannot be changed.",
    );
}

const calendarGone = () => new ClientError("NOT_FOUND", "This calendar is no longer connected.");
const eventGone = () => new ClientError("NOT_FOUND", "This event no longer exists.");
const accessRefused = () =>
  new ConnectedCalendarError(
    "FORBIDDEN",
    "calendar_access_refused",
    "The calendar's server refused the change. Sign in to it again.",
  );
const writeUncertain = () =>
  new ConnectedCalendarError(
    "SERVICE_UNAVAILABLE",
    "calendar_write_uncertain",
    "The change may have been saved. Check the calendar before trying again.",
  );
const unavailable = () =>
  new ConnectedCalendarError(
    "SERVICE_UNAVAILABLE",
    "calendar_unavailable",
    "The calendar's server is not answering. Try again in a moment.",
  );

function writeError(failure: CalendarToolFailure): ClientError {
  switch (failure.reason) {
    case "transport":
      return transportWriteError(failure.outcome);
    case "forbidden":
      return accessRefused();
    case "read_only":
      return new ConnectedCalendarError(
        "FORBIDDEN",
        "calendar_read_only",
        "You can only view this calendar.",
      );
    case "not_found":
      return eventGone();
    case "unsupported":
      return new CalendarUnsupportedError("This calendar cannot make this change.");
    case "invalid":
      return new ConnectedCalendarError(
        "BAD_REQUEST",
        "calendar_invalid_change",
        "The calendar did not accept this change.",
      );
    case "rate_limited":
    case "failed":
      return unavailable();
  }
}

function transportWriteError(
  outcome: Extract<CalendarToolFailure, { reason: "transport" }>["outcome"],
): ClientError {
  switch (outcome.status) {
    case "needs_sign_in":
      return accessRefused();
    case "missing":
      return calendarGone();
    case "uncertain":
      return writeUncertain();
    case "unreachable":
    case "failed":
      return unavailable();
  }
}
