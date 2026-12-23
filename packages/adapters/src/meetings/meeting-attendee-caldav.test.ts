import type { MeetingJoinRequest } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  ATTENDEE_ORIGIN,
  AttendeeEmulator,
  attendeeSecret,
} from "../providers/meeting/attendee/attendee-emulator.test-support.js";
import { AttendeeMeetingProvider } from "../providers/meeting/attendee/attendee-meeting.js";
import { AttendeeScheduledBots } from "../providers/meeting/attendee/attendee-scheduled-bots.js";
import { attendeeWebhookKey } from "../providers/meeting/attendee/attendee-webhook.js";
import { CalDavCalendarProvider } from "../providers/meeting/caldav/caldav-calendar-provider.js";

const signal = new AbortController().signal;
const request: MeetingJoinRequest = {
  sessionId: "meeting-session-123",
  platform: "google_meet",
  meetingUrl: "https://meet.google.com/abc-defg-hij",
  botName: "Atlas · Bounce Bot",
  expiresAt: new Date("2126-11-23T11:00:00Z"),
};
const joinAt = new Date("2126-11-23T09:00:00Z");

describe("CalDAV with Attendee", () => {
  it("reserves a bot for an event and releases it with the last booking", async () => {
    const emulator = new AttendeeEmulator();
    const connection = { origin: ATTENDEE_ORIGIN, apiKey: "fake-key", fetch: emulator.fetch };
    const provider = new AttendeeMeetingProvider({
      ...connection,
      webhookKey: attendeeWebhookKey(attendeeSecret)!,
    });
    const calendar = new CalDavCalendarProvider({
      accounts: { load: async () => null },
      bots: new AttendeeScheduledBots({ ...connection, meeting: provider }),
      participantProvider: "attendee",
      fetch: async () => new Response("", { status: 500 }),
    });
    const externalId = await calendar.schedule("event", "key", joinAt, request, signal);
    expect(emulator.bot(externalId).state).toBe("scheduled");
    await calendar.unschedule("event", signal, {
      sessionId: request.sessionId,
      externalId,
      lastBooking: true,
    });
    expect(emulator.bots).toHaveLength(1);
  });
});
