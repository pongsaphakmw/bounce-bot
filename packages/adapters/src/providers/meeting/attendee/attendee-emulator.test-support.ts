import { createHmac } from "node:crypto";

export const ATTENDEE_ORIGIN = "https://attendee.example.test";
export const attendeeSecret = Buffer.from("fake-attendee-emulator-signing-key").toString("base64");
/** A bot that has already left a call, with a transcript and attendance to import. */
export const FINISHED_BOT_ID = "bot_FinishedBot00001";

const START = Date.parse("2026-11-19T18:00:00.000Z");
const PAGE = 2;
const POST_MEETING = ["ended", "fatal_error", "data_deleted"];

interface EmulatedBot {
  id: string;
  state: string;
  metadata: Record<string, string>;
  deduplication_key?: string;
  events: { type: string; sub_type?: string; created_at: string }[];
  recording_state: string;
  transcription_state: string;
  config: Record<string, unknown>;
}

const at = (seconds: number) => START + seconds * 1000;

/** Attendee's HTTP API as the adapter uses it, with its state rules. */
export class AttendeeEmulator {
  requests: { method: string; path: string; body: Record<string, unknown> | undefined }[] = [];
  bots: EmulatedBot[] = [];
  createStatus = 201;
  /** Accept the next create but lose its reply. */
  loseReply = false;
  /** No audio file is recorded, so `/recording` answers 404. */
  recordingAvailable = false;
  /** Set it where bots from several emulators share a database. */
  nextId = 1;
  private clock = 0;

  utterances: unknown[] = [
    {
      speaker_name: "Alex Rivera",
      timestamp_ms: at(2.6),
      transcription: { transcript: "Friday." },
    },
    { speaker_name: "Sam Chen", timestamp_ms: at(1.1), transcription: { transcript: "Yes." } },
  ];
  participants: unknown[] = [
    { id: "par_1", uuid: "u1", name: "Alex Rivera", is_host: true, user_uuid: "private" },
    { id: "par_2", uuid: "u2", name: "Sam Chen", is_host: false },
    { id: "par_3", uuid: "u3", name: "Jordan Lee", is_host: false },
  ];
  participantEvents: unknown[] = [
    { participant_uuid: "u1", event_type: "join", timestamp_ms: at(0) },
    { participant_uuid: "u2", event_type: "join", timestamp_ms: at(0.4) },
    { participant_uuid: "u2", event_type: "speech_start", timestamp_ms: at(1.1) },
    { participant_uuid: "u3", event_type: "join", timestamp_ms: at(312) },
    { participant_uuid: "u2", event_type: "leave", timestamp_ms: at(600) },
    { participant_uuid: "u2", event_type: "join", timestamp_ms: at(640.25) },
    { participant_uuid: "u3", event_type: "leave", timestamp_ms: at(1140) },
  ];

  constructor() {
    this.bots.push({
      id: FINISHED_BOT_ID,
      state: "ended",
      metadata: { meetingSessionId: "finished-session" },
      deduplication_key: "finished-session",
      events: [
        { type: "joined_meeting", created_at: new Date(START).toISOString() },
        { type: "recording_permission_granted", created_at: new Date(START).toISOString() },
      ],
      recording_state: "complete",
      transcription_state: "complete",
      config: {},
    });
  }

  bot(id: string) {
    const bot = this.bots.find((item) => item.id === id);
    if (!bot) throw new Error("No such emulated bot");
    return bot;
  }

  /** Moves a bot on, recording the event Attendee would. */
  move(id: string, state: string, type: string, subType?: string) {
    const bot = this.bot(id);
    bot.state = state;
    bot.events.push({
      type,
      ...(subType && { sub_type: subType }),
      created_at: new Date(at(++this.clock)).toISOString(),
    });
    if (state === "joined_recording") bot.recording_state = "in_progress";
    if ((state === "ended" || state === "fatal_error") && bot.recording_state === "in_progress") {
      bot.recording_state = "complete";
      bot.transcription_state = "complete";
    }
  }

  /** A signed `bot.state_change` delivery about the bot. Only ASCII, so sorting keys suffices. */
  delivery(id: string) {
    const bot = this.bot(id);
    const payload = {
      bot_id: bot.id,
      bot_metadata: bot.metadata,
      data: { new_state: bot.state },
      idempotency_key: "00000000-0000-4000-8000-000000000000",
      trigger: "bot.state_change",
    };
    const sorted = JSON.stringify(payload, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value,
    );
    const signature = createHmac("sha256", Buffer.from(attendeeSecret, "base64"))
      .update(sorted)
      .digest("base64");
    return {
      raw: JSON.stringify(payload, null, 1),
      headers: new Headers({ "x-webhook-signature": signature }),
    };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path: url.pathname, body });
    if (url.origin !== ATTENDEE_ORIGIN) throw new Error("The key left the configured origin");
    if (new Headers(init?.headers).get("authorization") !== "Token fake-key") {
      return new Response(null, { status: 401 });
    }
    if (url.pathname === "/api/v1/bots") {
      if (method === "POST") return this.create(body);
      const key = url.searchParams.get("deduplication_key");
      return this.page(
        url,
        this.bots.filter((bot) => bot.deduplication_key === key).map((bot) => this.view(bot)),
      );
    }
    const match = /^\/api\/v1\/bots\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);
    const bot = this.bots.find((item) => item.id === match?.[1]);
    if (!bot) return new Response(null, { status: 404 });
    const action = match?.[2];
    if (!action && method === "GET") return Response.json(this.view(bot));
    if (!action && method === "DELETE") {
      if (bot.state !== "scheduled") return new Response(null, { status: 400 });
      this.bots.splice(this.bots.indexOf(bot), 1);
      return new Response(null, { status: 200 });
    }
    if (!action && method === "PATCH") {
      if (bot.state !== "scheduled") return new Response(null, { status: 400 });
      Object.assign(bot.config, body);
      bot.metadata = body.metadata;
      return Response.json(this.view(bot));
    }
    if (action === "leave") {
      const leavable = /^(joined|joining|leaving_breakout|waiting_room|staged)/.test(bot.state);
      if (!leavable) return new Response(null, { status: 400 });
      this.move(bot.id, "leaving", "leave_requested");
      return Response.json(this.view(bot));
    }
    if (action === "delete_data") {
      if (bot.state !== "ended" && bot.state !== "fatal_error") {
        return new Response(null, { status: 400 });
      }
      this.move(bot.id, "data_deleted", "data_deleted");
      return Response.json(this.view(bot));
    }
    if (action === "recording") {
      return this.recordingAvailable
        ? Response.json({ url: "https://files.example.test/x", start_timestamp_ms: START })
        : new Response(null, { status: 404 });
    }
    if (action === "transcript") return Response.json(this.utterances);
    if (action === "participants") return this.page(url, this.participants);
    if (action === "participant_events") return this.page(url, this.participantEvents);
    return new Response(null, { status: 404 });
  };

  private create(body: Record<string, unknown>) {
    if (this.createStatus !== 201) {
      return new Response(null, { status: this.createStatus, headers: { "retry-after": "30" } });
    }
    const key = body.deduplication_key as string | undefined;
    if (
      this.bots.some((bot) => bot.deduplication_key === key && !POST_MEETING.includes(bot.state))
    ) {
      return new Response(null, { status: 400 });
    }
    const bot: EmulatedBot = {
      id: `bot_Emulated${this.nextId++}`,
      state: body.join_at ? "scheduled" : "joining",
      metadata: body.metadata as Record<string, string>,
      deduplication_key: key,
      events: body.join_at
        ? []
        : [{ type: "join_requested", created_at: new Date(START).toISOString() }],
      recording_state: "not_started",
      transcription_state: "not_started",
      config: body,
    };
    this.bots.push(bot);
    if (this.loseReply) {
      this.loseReply = false;
      throw new TypeError("fetch failed");
    }
    return Response.json(this.view(bot), { status: 201 });
  }

  private view({ config: _config, deduplication_key: _key, ...bot }: EmulatedBot) {
    return { ...bot, meeting_url: "https://meet.google.com/abc-defg-hij" };
  }

  private page(url: URL, rows: unknown[]) {
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const next = new URL(url);
    next.hostname = "elsewhere.example.test";
    next.searchParams.set("cursor", String(from + PAGE));
    return Response.json({
      next: from + PAGE < rows.length ? next.href : null,
      results: rows.slice(from, from + PAGE),
    });
  }
}
