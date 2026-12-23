import type { MeetingCalendarEvent } from "@rakazo/adapter-kit";
import { MeetingCalendarConnectRejected, RetryJobLaterError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { ScheduledMeetingBots } from "../../../meetings/calendar/scheduled-meeting-bots.js";
import { GoogleCalendarEmulator } from "./google-calendar-emulator.test-support.js";
import { GoogleCalendarProvider } from "./google-calendar-provider.js";

const signal = new AbortController().signal;
const now = new Date("2026-11-18T10:00:00Z");
const calendarId = "11111111-2222-3333-4444-555555555555";
const meet = "https://meet.google.com/abc-defg-hij";
const zoom = "https://example.zoom.us/j/123456789";

const timed = (hour: number) => ({
  start: { dateTime: `2026-11-20T${String(hour).padStart(2, "0")}:00:00Z` },
  end: { dateTime: `2026-11-20T${String(hour + 1).padStart(2, "0")}:00:00Z` },
});

function setup({ sealed = true } = {}) {
  const emulator = new GoogleCalendarEmulator();
  const bots: ScheduledMeetingBots = { schedule: vi.fn(async () => "bot"), cancel: vi.fn() };
  const provider = new GoogleCalendarProvider({
    clientId: "fake-client",
    clientSecret: "fake-secret",
    fetch: emulator.fetch,
    accounts: {
      load: async () => (sealed ? JSON.stringify({ refreshToken: emulator.refreshToken }) : null),
    },
    bots,
    participantProvider: "attendee",
    now: () => now,
  });
  return { emulator, provider, bots };
}

async function listed(provider: GoogleCalendarProvider, onIncomplete = vi.fn()) {
  const events: MeetingCalendarEvent[] = [];
  const window = { upcoming: now, startsThrough: new Date("2026-12-02T10:00:00Z"), onIncomplete };
  for await (const event of provider.listEvents(calendarId, window, signal)) events.push(event);
  return events;
}

const tokenRequests = (emulator: GoogleCalendarEmulator) =>
  emulator.requests.filter(({ url }) => url.pathname === "/token").length;

describe("Google Calendar events", () => {
  it("finds the meeting link wherever the event carries it", async () => {
    const { emulator, provider } = setup();
    emulator.put({
      id: "conference",
      ...timed(9),
      conferenceData: {
        entryPoints: [
          { entryPointType: "phone", uri: "tel:+10000000000" },
          { entryPointType: "video", uri: meet },
        ],
      },
    });
    emulator.put({ id: "hangout", ...timed(10), hangoutLink: meet });
    emulator.put({ id: "location", ...timed(11), location: `Online: ${zoom}` });
    emulator.put({
      id: "description",
      ...timed(12),
      description: `<a href="${zoom}?pwd=a&amp;x=1">Join</a>`,
    });
    emulator.put({ id: "none", ...timed(13), location: "Room 4" });
    expect((await listed(provider)).map((event) => event.meetingUrl)).toEqual([
      meet,
      meet,
      zoom,
      `${zoom}?pwd=a&x=1`,
      null,
    ]);
  });

  it("drops cancelled events and occurrences and keeps a moved occurrence's identity", async () => {
    const { emulator, provider } = setup();
    const instance = { id: "weekly_20261120T090000Z", recurringEventId: "weekly" };
    emulator.put({ ...instance, ...timed(9), hangoutLink: meet });
    const [before] = await listed(provider);
    emulator.put({ ...instance, ...timed(15), hangoutLink: meet });
    const [moved] = await listed(provider);
    expect(moved).toMatchObject({ id: before!.id, seriesId: "weekly" });
    expect(moved!.startsAt).toEqual(new Date("2026-11-20T15:00:00Z"));
    expect(await provider.getEvent(before!.id, signal)).toEqual(moved);

    emulator.put({ id: instance.id, status: "cancelled" });
    expect(await listed(provider)).toEqual([]);
    expect(await provider.getEvent(before!.id, signal)).toBeNull();
    emulator.events.clear();
    expect(await provider.getEvent(before!.id, signal)).toBeNull();
    expect(provider.canConfirmAbsence(before!.id)).toBe(true);
  });

  it("never gives an all-day event a time to join, and marks a declined one", async () => {
    const { emulator, provider } = setup();
    emulator.put({
      id: "allday",
      start: { date: "2026-11-20" },
      end: { date: "2026-11-21" },
      hangoutLink: meet,
    });
    emulator.put({
      id: "declined",
      ...timed(9),
      attendees: [
        { email: "me@example.test", self: true, responseStatus: "declined" },
        { email: "them@example.test" },
      ],
    });
    const [allDay, declined] = await listed(provider);
    expect(allDay).toMatchObject({ meetingUrl: null, declined: false });
    expect(declined).toMatchObject({ declined: true });
  });

  it("reports participants only when the attendee list is complete", async () => {
    const { emulator, provider } = setup();
    const me = { email: "me@example.test", self: true };
    const them = { email: "them@example.test" };
    const organizer = { email: "them@example.test" };
    const room = { email: "room@example.test", resource: true };
    const cases: Record<string, unknown>[] = [
      { attendees: [them, me, room] },
      { attendees: [them, me], attendeesOmitted: true },
      { attendees: [me] },
      { attendees: [them, me], guestsCanSeeOtherGuests: false },
      { attendees: Array.from({ length: 200 }, () => them) },
      {},
    ];
    for (const [index, extra] of cases.entries()) {
      emulator.put({ id: `case${index}`, ...timed(9 + index), organizer, ...extra });
    }
    expect((await listed(provider)).map((event) => event.participantEmails)).toEqual([
      [organizer.email, them.email, me.email],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("reads every page, and an ID too long to carry is still found", async () => {
    const { emulator, provider } = setup();
    emulator.pageSize = 2;
    for (let hour = 9; hour < 13; hour += 1) emulator.put({ id: `e${hour}`, ...timed(hour) });
    const longId = "x".repeat(300);
    emulator.put({ id: longId, ...timed(14) });
    const events = await listed(provider);
    expect(events).toHaveLength(5);
    const last = events.at(-1)!;
    expect(last.id.length).toBeLessThanOrEqual(256);
    expect(provider.eventCalendarId(last.id)).toBe(calendarId);
    expect(provider.canConfirmAbsence(last.id)).toBe(false);
    expect(await provider.getEvent(last.id, signal)).toEqual(last);
  });

  it("reports an incomplete read instead of passing the page limit off as the end", async () => {
    const { emulator, provider } = setup();
    emulator.pageSize = 1;
    for (let index = 0; index < 31; index += 1) emulator.put({ id: `e${index}`, ...timed(9) });
    const onIncomplete = vi.fn();
    expect(await listed(provider, onIncomplete)).toHaveLength(30);
    expect(onIncomplete).toHaveBeenCalledOnce();
  });
});

describe("Google Calendar sign-in and failures", () => {
  it("keeps one access token in memory and replaces an expired one", async () => {
    const { emulator, provider } = setup();
    emulator.put({ id: "event", ...timed(9) });
    await listed(provider);
    await listed(provider);
    expect(tokenRequests(emulator)).toBe(1);
    emulator.expireAccessTokens();
    expect(await listed(provider)).toHaveLength(1);
    expect(tokenRequests(emulator)).toBe(2);
  });

  it("is disconnected once Google refuses the refresh token", async () => {
    const { emulator, provider } = setup();
    await expect(provider.getConnection(calendarId, signal)).resolves.toMatchObject({
      status: "connected",
    });
    emulator.revoked.add(emulator.refreshToken);
    emulator.expireAccessTokens();
    await expect(listed(provider)).rejects.toThrow();
    await expect(provider.getConnection(calendarId, signal)).resolves.toMatchObject({
      status: "disconnected",
    });
  });

  it.each([
    ["a server error", 503, undefined],
    ["a quota error", 403, { error: { errors: [{ reason: "userRateLimitExceeded" }] } }],
    ["a rate limit", 429, undefined],
  ])("fails a read, and retries later, after %s", async (_name, status, body) => {
    const { emulator, provider } = setup();
    emulator.pageSize = 1;
    emulator.put({ id: "first", ...timed(9) });
    emulator.put({ id: "second", ...timed(10) });
    emulator.fail("pageToken=1", status, body, { "retry-after": "120" });
    await expect(listed(provider)).rejects.toMatchObject({ delayMs: 120_000 });
  });

  it("treats a failing token endpoint as temporary", async () => {
    const { emulator, provider } = setup();
    emulator.fail("/token", 503);
    await expect(provider.getConnection(calendarId, signal)).rejects.toBeInstanceOf(
      RetryJobLaterError,
    );
  });

  it("never reads a missing sign-in as an empty calendar", async () => {
    const { provider } = setup({ sealed: false });
    await expect(listed(provider)).rejects.toThrow("sign-in is not available");
  });

  it("asks only to read, and refuses a sign-in without calendar access", async () => {
    const { emulator, provider } = setup();
    const url = new URL(
      provider.authorizationUrl({ state: "s", challenge: "c", redirectUri: "https://a.test/cb" }),
    );
    expect(url.searchParams.get("scope")?.split(" ")).toEqual([
      "https://www.googleapis.com/auth/calendar.events.readonly",
      "https://www.googleapis.com/auth/userinfo.email",
    ]);
    emulator.grantedScope = "https://www.googleapis.com/auth/userinfo.email";
    await expect(
      provider.connect(
        { connectionRef: "ref", code: "fake-code", verifier: "v", redirectUri: "https://a.test" },
        signal,
      ),
    ).rejects.toBeInstanceOf(MeetingCalendarConnectRejected);
    expect(emulator.revoked).toContain(emulator.refreshToken);
  });

  it("revokes on disconnect, and a failing revocation does not stop it", async () => {
    const { emulator, provider } = setup();
    await provider.disconnect(calendarId, signal);
    expect(emulator.revoked).toContain(emulator.refreshToken);
    emulator.revoked.clear();
    for (let attempt = 0; attempt < 3; attempt += 1) emulator.fail("/revoke", 503);
    await expect(provider.disconnect(calendarId, signal)).resolves.toBeUndefined();
    expect(emulator.revoked.size).toBe(0);
  });
});
