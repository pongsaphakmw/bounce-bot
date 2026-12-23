import type { MeetingJoinRequest } from "@rakazo/adapter-kit";
import { MeetingCalendarScheduleRejected } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { configuredMeetingMedia } from "../../../meetings/meeting-media-grant.js";
import { configuredMeetingProviders } from "../../../meetings/meeting-provider.js";
import {
  ATTENDEE_ORIGIN,
  AttendeeEmulator,
  attendeeSecret,
  FINISHED_BOT_ID,
} from "./attendee-emulator.test-support.js";
import { AttendeeMeetingProvider } from "./attendee-meeting.js";
import { AttendeeScheduledBots } from "./attendee-scheduled-bots.js";
import { attendeeWebhookKey, verifyAttendeeWebhook } from "./attendee-webhook.js";

const signal = new AbortController().signal;
const request: MeetingJoinRequest = {
  sessionId: "meeting-session-123",
  platform: "google_meet",
  meetingUrl: "https://meet.google.com/abc-defg-hij",
  botName: "Atlas 🤖 · Bounce Bot",
  expiresAt: new Date("2126-11-23T11:00:00Z"),
};
const joinAt = new Date("2126-11-23T09:00:00Z");

function setup() {
  const emulator = new AttendeeEmulator();
  const connection = { origin: ATTENDEE_ORIGIN, apiKey: "fake-key", fetch: emulator.fetch };
  const provider = new AttendeeMeetingProvider({
    ...connection,
    webhookKey: attendeeWebhookKey(attendeeSecret)!,
  });
  const bots = new AttendeeScheduledBots({ ...connection, meeting: provider });
  return { emulator, provider, bots };
}

const media = configuredMeetingMedia({
  MEETING_PUBLIC_ORIGIN: "https://api.example.test",
  MEETING_SIGNING_KEY: "2a".repeat(32),
  MEETING_LIVE_VOICE: "true",
})!;

describe("Attendee webhook signatures", () => {
  // The key, signature and body were produced outside this code, by Python: the signature over
  // json.dumps(sort_keys=True, ensure_ascii=False, separators=(",", ":")) and the body by
  // json.dumps with its defaults, as the sender writes it.
  const key = attendeeWebhookKey("ZmFrZS1hdHRlbmRlZS13ZWJob29rLXNlY3JldC0zMmI=")!;
  const signature = "BWrOhUdJlfA85rt/sXgFtqBEjHQt2LcG5eCK30BHqsc=";
  const body = String.raw`{"trigger": "bot.state_change", "idempotency_key": "00000000-0000-4000-8000-000000000001", "bot_metadata": {"meetingSessionId": "meeting-session-123", "note": "\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35\u0e04\u0e23\u0e31\u0e1a \ud83d\ude00 a/b\n\t\u0001\u007f\u2028"}, "bot_id": "bot_ExampleBot000001", "data": {"new_state": "ended", "z": {"b": [1, 1.0, -0.0, 1e-07, 1e+16, 12345678901234567890, true, null], "a": {}}, "10": 1, "2": 2, "\uff61": 3, "\ud83d\ude00": 4}}`;
  const signed = new Headers({ "x-webhook-signature": signature });

  it("accepts the sender's signature over its own form of the JSON", () => {
    expect(verifyAttendeeWebhook(key, body, signed)).toMatchObject({
      bot_id: "bot_ExampleBot000001",
    });
  });

  it("refuses a wrong secret, a changed body and a missing header", () => {
    const other = attendeeWebhookKey(Buffer.from("another-fake-signing-key").toString("base64"))!;
    expect(verifyAttendeeWebhook(other, body, signed)).toBeNull();
    expect(verifyAttendeeWebhook(key, body.replace("ended", "ready"), signed)).toBeNull();
    expect(verifyAttendeeWebhook(key, body.replace("1.0,", "1,"), signed)).toBeNull();
    expect(verifyAttendeeWebhook(key, body, new Headers())).toBeNull();
    expect(verifyAttendeeWebhook(key, "not json", signed)).toBeNull();
    expect(verifyAttendeeWebhook(key, "[".repeat(100_000), signed)).toBeNull();
    expect(verifyAttendeeWebhook(key, `"${"a".repeat(200_000)}"`, signed)).toBeNull();
    expect(setup().provider.verifyWebhook(body, new Headers())).toBe("invalid");
  });

  it("answers with the bot as it is now, whatever the delivery said", async () => {
    const { emulator, provider } = setup();
    const { externalId } = await provider.join(request, signal);
    emulator.move(externalId, "waiting_room", "put_in_waiting_room");
    const old = emulator.delivery(externalId);
    emulator.move(externalId, "joined_recording", "recording_permission_granted");
    expect(await provider.verifyWebhook(old.raw, old.headers)).toMatchObject({
      externalId,
      sessionId: request.sessionId,
      status: "joined",
    });
  });
});

describe("Attendee bots", () => {
  it("asks for an announced bot with the same waiting and leaving times", async () => {
    const { emulator, provider } = setup();
    await provider.join(media.buildJoin({ ...request, platform: "zoom" }), signal);
    expect(emulator.requests[0]?.body).toMatchObject({
      bot_name: "Atlas · Bounce Bot",
      deduplication_key: request.sessionId,
      metadata: { meetingSessionId: request.sessionId },
      bot_chat_message: { to: "everyone", message: expect.stringContaining("may reply aloud") },
      voice_agent_settings: { url: expect.stringContaining("/api/meetings/media#") },
      zoom_settings: { sdk: "web" },
      // A file is recorded only here, so that the Zoom web client asks the host's permission.
      recording_settings: { format: "mp3" },
      automatic_leave_settings: { waiting_room_timeout_seconds: 180, max_uptime_seconds: 7200 },
    });
    expect(emulator.requests[0]?.body).not.toHaveProperty("transcription_settings");
  });

  it.each([
    ["google_meet", true],
    ["zoom", false],
  ] as const)("records no audio file (%s, camera %s)", async (platform, camera) => {
    const { emulator, provider } = setup();
    const input = { ...request, platform };
    await provider.join(camera ? media.buildJoin(input) : input, signal);
    expect(emulator.requests[0]?.body).toMatchObject({ recording_settings: { format: "none" } });
  });

  it("finds the bot of a join whose reply was lost, and never adds a second", async () => {
    const { emulator, provider } = setup();
    emulator.loseReply = true;
    await expect(provider.join(request, signal)).rejects.toThrow("fetch failed");
    const found = await provider.find(request.sessionId, signal);
    expect(found).toMatchObject({ sessionId: request.sessionId, status: "joining" });
    await expect(provider.join(request, signal)).resolves.toMatchObject({
      externalId: found!.externalId,
    });
    expect(emulator.bots).toHaveLength(2);
  });

  it("picks the unfinished bot of a session over its finished ones, across pages", async () => {
    const { emulator, provider } = setup();
    for (let index = 0; index < 3; index++) {
      const { externalId } = await provider.join(request, signal);
      emulator.move(externalId, "fatal_error", "fatal_error");
    }
    const live = await provider.join(request, signal);
    expect((await provider.find(request.sessionId, signal))?.externalId).toBe(live.externalId);
  });

  it.each([
    ["waiting_room_timeout_exceeded", "admission"],
    ["request_to_join_denied", "admission"],
    ["meeting_not_found", "join"],
  ])("takes no for an answer (%s)", async (subType, error) => {
    const { emulator, provider } = setup();
    const { externalId } = await provider.join(request, signal);
    emulator.move(externalId, "waiting_room", "put_in_waiting_room");
    emulator.move(externalId, "fatal_error", "could_not_join_meeting", subType);
    expect(await provider.get(externalId, signal)).toMatchObject({ status: "failed", error });
  });

  it("maps a refused capture, and says nothing about a state it does not know", async () => {
    const { emulator, provider } = setup();
    const { externalId } = await provider.join(request, signal);
    emulator.move(externalId, "joined_recording_permission_denied", "recording_permission_denied");
    expect(await provider.get(externalId, signal)).toMatchObject({ error: "capture" });
    emulator.move(externalId, "a_state_added_later", "something_new");
    expect(await provider.get(externalId, signal)).not.toHaveProperty("status");
  });

  it("imports a transcript on the recording's own clock and removes the data", async () => {
    const { provider } = setup();
    expect(await provider.requestTranscript(FINISHED_BOT_ID, signal)).toEqual({
      id: FINISHED_BOT_ID,
      ready: true,
      partial: false,
    });
    expect(await provider.downloadTranscript(FINISHED_BOT_ID, signal)).toEqual([
      { speaker: "Sam Chen", startMs: 1100, text: "Yes." },
      { speaker: "Alex Rivera", startMs: 2600, text: "Friday." },
    ]);
    await provider.deleteRecording(FINISHED_BOT_ID, signal);
    await expect(provider.deleteRecording(FINISHED_BOT_ID, signal)).resolves.toBeUndefined();
  });

  it("marks a transcript with failed utterances partial and silence as empty", async () => {
    const { emulator, provider } = setup();
    emulator.bot(FINISHED_BOT_ID).transcription_state = "failed";
    expect(await provider.requestTranscript(FINISHED_BOT_ID, signal)).toMatchObject({
      ready: true,
      partial: true,
    });
    expect(await provider.transcriptReady(FINISHED_BOT_ID, signal)).toBe("partial");
    expect(await provider.downloadTranscript(FINISHED_BOT_ID, signal)).toHaveLength(2);
    emulator.bot(FINISHED_BOT_ID).transcription_state = "not_started";
    emulator.utterances = [];
    expect(await provider.get(FINISHED_BOT_ID, signal)).toMatchObject({
      recordingId: FINISHED_BOT_ID,
    });
    expect(await provider.requestTranscript(FINISHED_BOT_ID, signal)).toMatchObject({
      ready: true,
      partial: false,
    });
    expect(await provider.downloadTranscript(FINISHED_BOT_ID, signal)).toEqual([]);
  });

  it("keeps what a crashed bot captured, as part of a meeting, and removes it", async () => {
    const { emulator, provider } = setup();
    const { externalId } = await provider.join(request, signal);
    emulator.move(externalId, "joined_recording", "recording_permission_granted");
    emulator.move(externalId, "fatal_error", "fatal_error");
    expect(await provider.get(externalId, signal)).toMatchObject({
      status: "processing",
      recordingId: externalId,
    });
    expect(await provider.requestTranscript(externalId, signal)).toMatchObject({
      ready: true,
      partial: true,
    });
    expect(await provider.downloadTranscript(externalId, signal)).toHaveLength(2);
    expect(await provider.downloadAttendees(externalId, signal)).toMatchObject({
      complete: false,
    });
    await provider.deleteRecording(externalId, signal);
    expect(emulator.bot(externalId).state).toBe("data_deleted");
  });

  it("counts from a recording file's own start when there is one", async () => {
    const { emulator, provider } = setup();
    emulator.recordingAvailable = true;
    const attendance = await provider.downloadAttendees(FINISHED_BOT_ID, signal);
    expect(attendance?.attendees[2]?.intervals).toEqual([{ joinedMs: 312_000, leftMs: 1_140_000 }]);
  });

  it("does not remove the data of a bot still in the call", async () => {
    const { provider } = setup();
    const { externalId } = await provider.join(request, signal);
    await expect(provider.deleteRecording(externalId, signal)).rejects.toThrow("HTTP 400");
  });

  it("rejects a join with the provider's retry delay", async () => {
    const { emulator, provider } = setup();
    emulator.createStatus = 429;
    await expect(provider.join(request, signal)).rejects.toMatchObject({ retryAfterMs: 30_000 });
  });
});

describe("Attendee scheduled bots", () => {
  it("reserves once, moves it, and replaces it when the camera page changes", async () => {
    const { emulator, bots } = setup();
    const id = await bots.schedule(request, joinAt, signal);
    expect(await bots.schedule(request, joinAt, signal)).toBe(id);
    const moved = { ...request, meetingUrl: "https://meet.google.com/xyz-abcd-efg" };
    expect(await bots.schedule(moved, new Date("2126-11-23T10:00:00Z"), signal)).toBe(id);
    expect(emulator.bot(id).config).toMatchObject({
      meeting_url: moved.meetingUrl,
      join_at: "2126-11-23T10:00:00.000Z",
    });
    const next = await bots.schedule(media.buildJoin(moved), joinAt, signal);
    expect(next).not.toBe(id);
    expect(emulator.bots.map((bot) => bot.id)).toEqual([FINISHED_BOT_ID, next]);
  });

  it("finds a reservation whose reply was lost", async () => {
    const { emulator, bots } = setup();
    emulator.loseReply = true;
    await expect(bots.schedule(request, joinAt, signal)).rejects.toThrow("fetch failed");
    expect(await bots.schedule(request, joinAt, signal)).toBe(emulator.bots[1]!.id);
    expect(emulator.bots).toHaveLength(2);
  });

  it("deletes a cancelled reservation", async () => {
    const { emulator, bots } = setup();
    await bots.schedule(request, joinAt, signal);
    await bots.cancel(request.sessionId, null, signal);
    expect(emulator.bots).toHaveLength(1);
  });

  it("keeps a staged bot's booking on a change, and tells it to leave on a cancel", async () => {
    const { emulator, bots, provider } = setup();
    const id = await bots.schedule(request, joinAt, signal);
    emulator.move(id, "staged", "staged");
    const change = bots.schedule(request, new Date("2126-11-23T10:00:00Z"), signal);
    await expect(change).rejects.toBeInstanceOf(MeetingCalendarScheduleRejected);
    await expect(change).rejects.toMatchObject({ existingReservation: true });
    await bots.cancel(request.sessionId, id, signal);
    expect(emulator.bot(id).state).toBe("leaving");
    emulator.move(id, "fatal_error", "could_not_join_meeting", "leave_requested_before_bot_joined");
    expect(await provider.get(id, signal)).toMatchObject({ status: "ended" });
  });
});

describe("selecting Attendee", () => {
  const env = {
    MEETING_PROVIDER: "attendee",
    MEETING_API_URL: ATTENDEE_ORIGIN,
    MEETING_API_KEY: "fake-key",
    MEETING_WEBHOOK_SECRET: attendeeSecret,
  };

  it.each(["MEETING_API_URL", "MEETING_API_KEY", "MEETING_WEBHOOK_SECRET"])(
    "stops startup without %s, naming it",
    async (name) => {
      await expect(configuredMeetingProviders({ ...env, [name]: "" })).rejects.toThrow(name);
    },
  );

  it("needs HTTPS to reach another host unless the operator trusts the network", async () => {
    const plain = { ...env, MEETING_API_URL: "http://attendee:8000" };
    await expect(configuredMeetingProviders(plain)).rejects.toThrow("MEETING_API_URL");
    await expect(
      configuredMeetingProviders({ ...plain, MEETING_API_ALLOW_INSECURE_HTTP: "true" }),
    ).resolves.toHaveProperty("meeting");
    await expect(
      configuredMeetingProviders({ ...env, MEETING_API_URL: "http://127.0.0.1:8000" }),
    ).resolves.toHaveProperty("meeting");
  });

  it("runs without a calendar unless Google sign-in is configured", async () => {
    const { meeting, calendar } = await configuredMeetingProviders(env);
    expect(meeting?.describe().id).toBe("attendee");
    expect(calendar).toBeUndefined();
  });

  it.each([
    ["MEETING_CALENDAR_CLIENT_ID", "MEETING_CALENDAR_CLIENT_SECRET"],
    ["MEETING_CALENDAR_CLIENT_SECRET", "MEETING_CALENDAR_CLIENT_ID"],
  ])("stops startup with only %s, naming %s", async (set, missing) => {
    await expect(configuredMeetingProviders({ ...env, [set]: "fake" })).rejects.toThrow(missing);
  });

  it("reads Google Calendar itself with both sign-in settings", async () => {
    const { calendar } = await configuredMeetingProviders(
      { ...env, MEETING_CALENDAR_CLIENT_ID: "fake", MEETING_CALENDAR_CLIENT_SECRET: "fake" },
      { load: async () => null },
    );
    expect(calendar).toMatchObject({ id: "google-calendar", participantProvider: "attendee" });
  });

  it("uses CalDAV with Attendee's scheduled bots", async () => {
    const { calendar } = await configuredMeetingProviders(
      { ...env, MEETING_CALENDAR_PROVIDER: "caldav" },
      { load: async () => null },
    );
    expect(calendar).toMatchObject({ id: "caldav", participantProvider: "attendee" });
  });

  it("refuses transcription settings that are not a JSON object", async () => {
    await expect(
      configuredMeetingProviders({ ...env, MEETING_TRANSCRIPTION: "[1]" }),
    ).rejects.toThrow("MEETING_TRANSCRIPTION");
  });
});
