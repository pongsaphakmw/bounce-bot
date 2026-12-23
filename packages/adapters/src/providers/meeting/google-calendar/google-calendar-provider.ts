import { createHash, randomUUID } from "node:crypto";
import type {
  CreateMeetingReservation,
  MeetingCalendarAccountStore,
  MeetingCalendarConnectionState,
  MeetingCalendarEvent,
  MeetingCalendarProvider,
  MeetingCalendarRelease,
  MeetingJoinRequest,
} from "@rakazo/adapter-kit";
import { MeetingCalendarConnectRejected, RetryJobLaterError } from "@rakazo/adapter-kit";
import {
  cancelResponseBody,
  parseRetryAfter,
  readBoundedJsonResponse,
  retry,
  sliceWellFormed,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { GoogleOAuthClient } from "../../../meetings/calendar/google-sign-in.js";
import {
  GOOGLE_EVENTS_SCOPE,
  googleAuthorizationUrl,
  readGoogleTokenReply,
  redeemGoogleCode,
  requestGoogleToken,
} from "../../../meetings/calendar/google-sign-in.js";
import type { ScheduledMeetingBots } from "../../../meetings/calendar/scheduled-meeting-bots.js";
import { findMeetingLink } from "../../../meetings/meeting-link.js";

interface GoogleCalendarOptions extends GoogleOAuthClient {
  accounts: MeetingCalendarAccountStore;
  bots: ScheduledMeetingBots;
  /** The meeting provider that runs the reserved participants. */
  participantProvider: string;
  now?: () => Date;
}

const EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_LOOKAHEAD_MS = 14 * DAY_MS;
/** Longest event ID the API contract accepts. */
const MAX_EVENT_ID_LENGTH = 256;
const MAX_ATTENDEES = 200;
const PAGE_SIZE = 100;
const MAX_PAGES = 30;
const MAX_PAGE_BYTES = 10 * 1024 * 1024;
const TOKEN_MARGIN_MS = 60_000;
const BUSY_RETRY_MS = 60_000;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"]);
const EVENT_FIELDS =
  "id,status,summary,start,end,recurringEventId,organizer(email,self)," +
  "attendees(email,self,resource,responseStatus),attendeesOmitted,guestsCanSeeOtherGuests," +
  "conferenceData(entryPoints(entryPointType,uri)),hangoutLink,location,description";

const sealedAccount = z.object({ refreshToken: z.string().min(1) });

const eventTime = z.object({
  date: z.iso.date().optional(),
  dateTime: z.iso.datetime({ offset: true }).optional(),
});
const rawEvent = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  summary: z.string().optional(),
  start: eventTime.optional(),
  end: eventTime.optional(),
  recurringEventId: z.string().optional(),
  organizer: z.object({ email: z.string().optional(), self: z.boolean().optional() }).optional(),
  attendees: z
    .array(
      z.object({
        email: z.string().optional(),
        self: z.boolean().optional(),
        resource: z.boolean().optional(),
        responseStatus: z.string().optional(),
      }),
    )
    .optional(),
  attendeesOmitted: z.boolean().optional(),
  guestsCanSeeOtherGuests: z.boolean().optional(),
  conferenceData: z
    .object({
      entryPoints: z
        .array(z.object({ entryPointType: z.string().optional(), uri: z.string().optional() }))
        .optional(),
    })
    .optional(),
  hangoutLink: z.string().optional(),
  location: z.string().optional(),
  description: z.string().optional(),
});
const eventPage = z.object({
  items: z.array(rawEvent).default([]),
  nextPageToken: z.string().min(1).optional(),
});
const apiError = z.object({
  error: z.object({ errors: z.array(z.object({ reason: z.string().optional() })).optional() }),
});

/** Google no longer honors the member's sign-in; only signing in again restores it. */
class SignInRefused extends Error {}

/**
 * Reads a member's primary Google calendar with a refresh token Rakazo keeps sealed, and reserves
 * meeting participants through the meeting provider. It reads on `refreshIntervalMs` instead of
 * using push channels, which need a verified domain and renewal.
 */
export class GoogleCalendarProvider implements MeetingCalendarProvider {
  readonly id = "google-calendar";
  readonly calendarLabel = "Google Calendar";
  readonly refreshIntervalMs = 5 * 60_000;
  readonly schedulesPerSession = true;
  readonly participantProvider: string;

  /** Access tokens live only in this process's memory. */
  private readonly accessTokens = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly options: GoogleCalendarOptions) {
    this.participantProvider = options.participantProvider;
  }

  authorizationUrl(input: { state: string; challenge: string; redirectUri: string }) {
    return googleAuthorizationUrl({ ...input, clientId: this.options.clientId });
  }

  async connect(
    input: { connectionRef: string; code: string; verifier: string; redirectUri: string },
    signal: AbortSignal,
  ) {
    const { refreshToken, scopes } = await redeemGoogleCode(this.options, input, signal);
    // Google lets a member leave a scope unticked and still finishes the sign-in.
    if (scopes && !scopes.includes(GOOGLE_EVENTS_SCOPE)) {
      await this.revoke(refreshToken, signal);
      throw new MeetingCalendarConnectRejected(
        "Allow access to your calendar events, then start sign-in again.",
      );
    }
    return { calendarId: randomUUID(), account: JSON.stringify({ refreshToken }) };
  }

  async getConnection(
    calendarId: string,
    signal: AbortSignal,
  ): Promise<MeetingCalendarConnectionState | null> {
    const account = await this.account(calendarId, signal);
    if (!account) return null;
    try {
      await this.accessToken(calendarId, account.refreshToken, signal);
    } catch (error) {
      if (error instanceof SignInRefused) return { calendarId, status: "disconnected" };
      throw error;
    }
    return { calendarId, status: "connected" };
  }

  async findConnection() {
    // Connections are bound to their calendar by the write that seals their sign-in.
    return null;
  }

  async disconnect(calendarId: string, signal: AbortSignal) {
    const account = await this.account(calendarId, signal, { includeDisconnecting: true });
    this.accessTokens.delete(calendarId);
    if (account) await this.revoke(account.refreshToken, signal);
  }

  async *listEvents(
    calendarId: string,
    filter: Parameters<MeetingCalendarProvider["listEvents"]>[1],
    signal: AbortSignal,
  ): AsyncIterable<MeetingCalendarEvent> {
    const from = filter.upcoming ?? this.now();
    const through = filter.startsThrough ?? new Date(from.getTime() + DEFAULT_LOOKAHEAD_MS);
    for await (const event of this.read(calendarId, from, through, filter.onIncomplete, signal)) {
      // Google's lower bound is on the end time; the service asks by start time.
      if (filter.upcoming && event.startsAt < filter.upcoming) continue;
      yield event;
    }
  }

  canConfirmAbsence(eventId: string) {
    return this.decodeEventId(eventId)?.kind === "google";
  }

  async getEvent(eventId: string, signal: AbortSignal): Promise<MeetingCalendarEvent | null> {
    const decoded = this.decodeEventId(eventId);
    if (!decoded) return null;
    const { calendarId } = decoded;
    if (decoded.kind === "digest") {
      // Rare: Google's ID was too long to carry. Include meetings that already started.
      const now = this.now().getTime();
      const events = this.read(
        calendarId,
        new Date(now - DAY_MS),
        new Date(now + DEFAULT_LOOKAHEAD_MS),
        undefined,
        signal,
      );
      for await (const event of events) if (event.id === eventId) return event;
      return null;
    }
    const url = new URL(`${EVENTS_URL}/${encodeURIComponent(decoded.googleId)}`);
    url.searchParams.set("maxAttendees", String(MAX_ATTENDEES));
    url.searchParams.set("fields", EVENT_FIELDS);
    const response = await this.request(calendarId, url, signal);
    if (response.status === 404 || response.status === 410) {
      cancelResponseBody(response);
      return null;
    }
    const raw = rawEvent.parse(await readBoundedJsonResponse(response, MAX_PAGE_BYTES, signal));
    return this.toEvent(calendarId, raw);
  }

  eventCalendarId(eventId: string) {
    return this.decodeEventId(eventId)?.calendarId ?? null;
  }

  async schedule(
    _eventId: string,
    _scheduleKey: string,
    startsAt: Date,
    request: MeetingJoinRequest,
    signal: AbortSignal,
    createOnce?: CreateMeetingReservation,
  ) {
    return this.options.bots.schedule(request, startsAt, signal, createOnce);
  }

  async unschedule(_eventId: string, signal: AbortSignal, release?: MeetingCalendarRelease) {
    if (!release?.lastBooking) return;
    await this.options.bots.cancel(
      release.sessionId,
      release.externalId,
      signal,
      release.pendingUntil,
    );
  }

  verifyChange() {
    return null;
  }

  /** A failed page throws, so a partial read never passes for a shorter calendar. */
  private async *read(
    calendarId: string,
    from: Date,
    through: Date,
    onIncomplete: ((affected: (eventId: string) => boolean) => void) | undefined,
    signal: AbortSignal,
  ) {
    const url = new URL(EVENTS_URL);
    url.search = new URLSearchParams({
      singleEvents: "true",
      orderBy: "startTime",
      timeMin: from.toISOString(),
      // Exclusive, and Google ignores milliseconds.
      timeMax: new Date(through.getTime() + 1_000).toISOString(),
      maxResults: String(PAGE_SIZE),
      maxAttendees: String(MAX_ATTENDEES),
      fields: `nextPageToken,items(${EVENT_FIELDS})`,
    }).toString();
    const seen = new Set<string>();
    for (let pages = 0; pages < MAX_PAGES; pages += 1) {
      const response = await this.request(calendarId, url, signal);
      if (!response.ok) {
        cancelResponseBody(response);
        throw new Error(`Google Calendar returned HTTP ${response.status}.`);
      }
      const page = eventPage.parse(await readBoundedJsonResponse(response, MAX_PAGE_BYTES, signal));
      for (const raw of page.items) {
        const event = this.toEvent(calendarId, raw);
        if (event) yield event;
      }
      if (!page.nextPageToken) return;
      if (seen.has(page.nextPageToken)) throw new Error("Invalid calendar event pagination.");
      seen.add(page.nextPageToken);
      url.searchParams.set("pageToken", page.nextPageToken);
    }
    onIncomplete?.(() => true);
  }

  /** Null for what no longer happens: a cancelled event carries little more than its ID. */
  private toEvent(calendarId: string, raw: z.output<typeof rawEvent>): MeetingCalendarEvent | null {
    if (raw.status === "cancelled") return null;
    const startsAt = raw.start?.dateTime ?? raw.start?.date;
    const endsAt = raw.end?.dateTime ?? raw.end?.date;
    if (!startsAt || !endsAt) return null;
    const attendees = raw.attendees ?? [];
    // A list cut short, or hidden from guests, can hold only the member.
    const complete =
      !raw.attendeesOmitted &&
      attendees.length < MAX_ATTENDEES &&
      attendees.some((person) => !person.self) &&
      (raw.guestsCanSeeOtherGuests !== false || raw.organizer?.self === true);
    // An all-day event has no time to join at.
    const timed = Boolean(raw.start?.dateTime);
    return {
      id: this.eventId(calendarId, raw.id),
      calendarId,
      seriesId: raw.recurringEventId ?? null,
      title: sliceWellFormed(raw.summary?.trim() ?? "", 300),
      startsAt: new Date(startsAt),
      endsAt: new Date(endsAt),
      meetingUrl: timed
        ? findMeetingLink(
            [
              ...(raw.conferenceData?.entryPoints ?? [])
                .filter((entry) => entry.entryPointType === "video")
                .map((entry) => entry.uri ?? ""),
              raw.hangoutLink ?? "",
            ],
            // Descriptions are HTML.
            [raw.location ?? "", (raw.description ?? "").replaceAll("&amp;", "&")],
          )
        : null,
      cancelled: false,
      declined: attendees.some((person) => person.self && person.responseStatus === "declined"),
      participantEmails: complete
        ? [
            raw.organizer?.email ?? "",
            ...attendees.filter((person) => !person.resource).map((person) => person.email ?? ""),
          ]
        : undefined,
    };
  }

  private eventId(calendarId: string, googleId: string) {
    const id = `${calendarId}.${googleId}`;
    return id.length <= MAX_EVENT_ID_LENGTH
      ? id
      : `${calendarId}~${createHash("sha256").update(googleId).digest("base64url")}`;
  }

  private decodeEventId(eventId: string) {
    const match = /^([0-9a-f-]{36})([.~])(.+)$/u.exec(eventId);
    if (!match) return null;
    const [, calendarId, separator, googleId] = match;
    return {
      kind: separator === "." ? ("google" as const) : ("digest" as const),
      calendarId: calendarId!,
      googleId: googleId!,
    };
  }

  /** Answers 404 and 410 as they are. Other failures throw, and busy ones retry later. */
  private async request(calendarId: string, url: URL, signal: AbortSignal) {
    const account = await this.account(calendarId, signal);
    // Never an empty result: the service cancels bookings for events that are gone.
    if (!account) throw new Error("The calendar's sign-in is not available.");
    for (let refreshed = false; ; refreshed = true) {
      const token = await this.accessToken(calendarId, account.refreshToken, signal);
      const response = await (this.options.fetch ?? fetch)(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal,
      });
      if (response.status === 401) {
        cancelResponseBody(response);
        this.accessTokens.delete(calendarId);
        if (!refreshed) continue;
        throw new Error("Google Calendar refused a new access token.");
      }
      if (response.ok || response.status === 404 || response.status === 410) return response;
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      if (response.status === 429 || response.status >= 500) {
        cancelResponseBody(response);
        throw new RetryJobLaterError(retryAfter ?? BUSY_RETRY_MS);
      }
      if (response.status === 403) {
        const body = apiError.safeParse(await readBoundedJsonResponse(response, 64 * 1024, signal));
        if (body.data?.error.errors?.some(({ reason }) => RATE_LIMIT_REASONS.has(reason ?? "")))
          throw new RetryJobLaterError(retryAfter ?? BUSY_RETRY_MS);
      } else {
        cancelResponseBody(response);
      }
      throw new Error(`Google Calendar returned HTTP ${response.status}.`);
    }
  }

  private async accessToken(calendarId: string, refreshToken: string, signal: AbortSignal) {
    const cached = this.accessTokens.get(calendarId);
    if (cached && cached.expiresAt > this.now().getTime()) return cached.value;
    const response = await requestGoogleToken(
      this.options,
      { refresh_token: refreshToken, grant_type: "refresh_token" },
      signal,
    );
    if (!response.ok) {
      if (response.status === 400) {
        const refused = await readGoogleTokenReply(
          response,
          z.object({ error: z.string() }),
          signal,
        );
        if (refused.error === "invalid_grant") {
          throw new SignInRefused("Google refused the calendar sign-in.");
        }
      } else {
        cancelResponseBody(response);
      }
      // Anything else, such as a rotated client secret, is not the member's doing.
      throw new RetryJobLaterError(
        parseRetryAfter(response.headers.get("retry-after")) ?? BUSY_RETRY_MS,
      );
    }
    const reply = await readGoogleTokenReply(
      response,
      z.object({ access_token: z.string().min(1), expires_in: z.number().positive() }),
      signal,
    );
    this.accessTokens.set(calendarId, {
      value: reply.access_token,
      expiresAt: this.now().getTime() + reply.expires_in * 1000 - TOKEN_MARGIN_MS,
    });
    return reply.access_token;
  }

  /** Best effort: a failure must not keep a member's calendar connected in Rakazo. */
  private async revoke(token: string, signal: AbortSignal) {
    await bestEffort(
      "revoke a calendar sign-in",
      retry(
        async () => {
          const response = await (this.options.fetch ?? fetch)(REVOKE_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token }),
            redirect: "error",
            signal,
          });
          cancelResponseBody(response);
          // 400 means the sign-in is already gone.
          if (!response.ok && response.status !== 400) {
            throw new Error(`Calendar sign-in revocation returned HTTP ${response.status}.`);
          }
        },
        { attempts: 3, signal, retryable: () => !signal.aborted },
      ),
    );
  }

  private async account(
    calendarId: string,
    signal: AbortSignal,
    options?: { includeDisconnecting?: boolean },
  ) {
    const sealed = await this.options.accounts.load(calendarId, signal, options);
    if (!sealed) return null;
    return sealedAccount.parse(JSON.parse(sealed));
  }

  private now() {
    return this.options.now?.() ?? new Date();
  }
}
