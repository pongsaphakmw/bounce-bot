import type { MeetingJoinRequest, MeetingObservation, MeetingProvider } from "@rakazo/adapter-kit";
import { MeetingJoinRejected } from "@rakazo/adapter-kit";
import type { MeetingAttendance, MeetingTurn } from "@rakazo/contracts";
import { cancelResponseBody, parseRetryAfter } from "@rakazo/core";
import { z } from "zod";
import { meetingAttendance } from "../../../meetings/meeting-attendance.js";
import { checkReservationRetry } from "../../../meetings/meeting-reservation-retry.js";
import type { AttendeeBot, AttendeeConnection } from "./attendee-api.js";
import { attendeeBot, attendeeBotId, callAttendee, readAttendee } from "./attendee-api.js";
import type { AttendeeBotSettings } from "./attendee-config.js";
import { buildAttendeeBotConfig } from "./attendee-config.js";
import { verifyAttendeeWebhook } from "./attendee-webhook.js";

const botPage = z.object({ next: z.string().nullish(), results: z.array(attendeeBot) });
const webhook = z.object({ trigger: z.string(), bot_id: attendeeBotId.nullish() });
const transcript = z.array(
  z.object({
    speaker_name: z.string().nullish(),
    timestamp_ms: z.number(),
    transcription: z.object({ transcript: z.string().nullish() }).nullish(),
  }),
);
const startOfRecording = z.object({ start_timestamp_ms: z.number().nullish() });
// Only what attendance needs: the provider's other participant fields are never read.
const person = z.object({
  uuid: z.string(),
  name: z.string().nullish(),
  is_host: z.boolean().nullish(),
});
const personEvent = z.object({
  participant_uuid: z.string(),
  event_type: z.string(),
  timestamp_ms: z.number(),
});

const SECOND = 1000;
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 100;
const WEBHOOK_READ_MS = 5 * SECOND;
/** States in which the bot has left for good, so its data can be read and removed. */
const FINISHED = ["ended", "fatal_error", "data_deleted"];

export class AttendeeMeetingProvider implements MeetingProvider {
  constructor(
    private readonly config: AttendeeConnection & AttendeeBotSettings & { webhookKey: Buffer },
  ) {}

  describe() {
    return {
      id: "attendee",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: {
        platforms: ["zoom", "google_meet", "microsoft_teams"] as const,
        attendees: true,
      },
    };
  }

  async join(input: MeetingJoinRequest, signal: AbortSignal) {
    const response = await this.call(
      "bots",
      signal,
      "POST",
      buildAttendeeBotConfig(input, this.config),
    );
    if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
      cancelResponseBody(response);
      // Attendee also answers 400 when this session already has a bot that has not finished.
      if (response.status === 400) {
        const existing = await this.findBot(input.sessionId, signal);
        if (existing && !FINISHED.includes(existing.state)) return this.observe(existing);
      }
      throw new MeetingJoinRejected(
        response.status === 429
          ? (parseRetryAfter(response.headers.get("retry-after")) ?? 30_000)
          : undefined,
      );
    }
    return this.observe(await this.read(response, attendeeBot, signal), input.sessionId);
  }

  async find(sessionId: string, signal: AbortSignal) {
    const bot = await this.findBot(sessionId, signal);
    return bot ? this.observe(bot, sessionId) : null;
  }

  /**
   * The session's bot. A session can have several finished bots and at most one unfinished: that
   * one wins, else the newest that still holds its data, else the newest.
   */
  async findBot(sessionId: string, signal: AbortSignal) {
    const bots: AttendeeBot[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({
        deduplication_key: sessionId,
        ...(cursor && { cursor }),
      });
      const result = await this.read(await this.call(`bots?${query}`, signal), botPage, signal);
      bots.push(...result.results);
      // Only the cursor is taken from the next link, so the key stays on the configured origin.
      cursor = result.next ? (URL.parse(result.next)?.searchParams.get("cursor") ?? null) : null;
      if (!cursor) break;
    }
    const own = bots.filter((bot) => bot.metadata?.meetingSessionId === sessionId).reverse();
    return (
      own.find((bot) => !FINISHED.includes(bot.state)) ??
      own.find((bot) => bot.state !== "data_deleted") ??
      own[0] ??
      null
    );
  }

  async get(externalId: string, signal: AbortSignal) {
    const bot = await this.fetchBot(externalId, signal);
    return bot ? this.observe(bot) : null;
  }

  async leave(externalId: string, signal: AbortSignal, options?: { scheduled: boolean }) {
    const bot = attendeeBotId.parse(externalId);
    const ended = () => ({ externalId, occurredAt: new Date(), status: "ended" as const });
    if (options?.scheduled && (await this.removeScheduled(bot, signal))) return ended();
    const response = await this.call(`bots/${bot}/leave`, signal, "POST");
    cancelResponseBody(response);
    if (options?.scheduled) checkReservationRetry(response);
    if (response.ok) return undefined;
    if (response.status === 404) return ended();
    if (response.status === 400) {
      const actual = await this.fetchBot(externalId, signal);
      if (!actual) return ended();
      if (actual.state === "post_processing" || FINISHED.includes(actual.state)) {
        return this.observe(actual);
      }
      if (actual.state === "leaving") return undefined;
      if (actual.state === "scheduled" && (await this.removeScheduled(bot, signal))) return ended();
    }
    throw new Error(`Meeting provider could not remove participant (HTTP ${response.status})`);
  }

  /** Deletes a bot still `scheduled`; false once it has been staged and has to leave instead. */
  async removeScheduled(botId: string, signal: AbortSignal) {
    const response = await this.call(`bots/${attendeeBotId.parse(botId)}`, signal, "DELETE");
    cancelResponseBody(response);
    if (response.ok || response.status === 404) return true;
    if (response.status === 400) return false;
    checkReservationRetry(response);
    throw new Error(`Could not cancel scheduled participant (HTTP ${response.status})`);
  }

  /**
   * Attendee transcribes during the call: one transcript per bot, under the bot's ID. It calls
   * the whole transcript failed when one utterance did, and a bot that crashed missed the rest
   * of the meeting, so both are partial: what was transcribed is still there to read.
   */
  async requestTranscript(recordingId: string, signal: AbortSignal) {
    const bot = await this.fetchBot(recordingId, signal);
    if (!bot || bot.state === "data_deleted") {
      return { id: recordingId, ready: false, failed: true };
    }
    // `not_started` once the bot has ended means nobody spoke, or transcription is off.
    const ready =
      (bot.state === "ended" || bot.state === "fatal_error") &&
      ["complete", "failed", "not_started"].includes(bot.transcription_state ?? "");
    const partial = bot.state === "fatal_error" || bot.transcription_state === "failed";
    return { id: recordingId, ready, partial: ready && partial };
  }

  async transcriptReady(transcriptId: string, signal: AbortSignal) {
    const { ready, partial } = await this.requestTranscript(transcriptId, signal);
    return partial ? "partial" : ready;
  }

  async downloadTranscript(transcriptId: string, signal: AbortSignal): Promise<MeetingTurn[]> {
    const bot = attendeeBotId.parse(transcriptId);
    const response = await this.call(`bots/${bot}/transcript`, signal);
    const rows = await this.read(response, transcript, signal, MAX_DOWNLOAD_BYTES);
    if (!rows.length) return [];
    const zero =
      (await this.recordingStart(bot, signal)) ??
      Math.min(...rows.map(({ timestamp_ms }) => timestamp_ms));
    return rows
      .flatMap(({ speaker_name, timestamp_ms, transcription }) => {
        const text = transcription?.transcript?.trim();
        if (!text) return [];
        return [
          {
            speaker: (speaker_name || "Unknown speaker").slice(0, 256),
            startMs: Math.max(0, Math.round(timestamp_ms - zero)),
            text: text.slice(0, 32_000),
          },
        ];
      })
      .sort((a, b) => a.startMs - b.startMs);
  }

  /** Attendee leaves the bot itself out of both lists. */
  async downloadAttendees(
    recordingId: string,
    signal: AbortSignal,
  ): Promise<MeetingAttendance | null> {
    const bot = attendeeBotId.parse(recordingId);
    const actual = await this.fetchBot(bot, signal);
    if (actual?.state !== "ended" && actual?.state !== "fatal_error") return null;
    const zero = await this.recordingStart(bot, signal);
    if (zero === undefined) return null;
    const people = await this.pages(`bots/${bot}/participants`, person, signal);
    const events = await this.pages(`bots/${bot}/participant_events`, personEvent, signal);
    const ids = new Map(people.rows.map(({ uuid }, index) => [uuid, index]));
    const attendance = meetingAttendance(
      people.rows.map(({ name, is_host }, id) => ({ id, name, is_host })),
      events.rows.map((event) => ({
        action: event.event_type,
        participant: { id: ids.get(event.participant_uuid) ?? -1 },
        timestamp: { relative: (event.timestamp_ms - zero) / SECOND },
      })),
    );
    // A bot that crashed saw only part of the meeting.
    const complete = people.complete && events.complete && actual.state === "ended";
    return complete ? attendance : { ...attendance, complete: false };
  }

  /** Removes the recording, transcript and participants. Only a finished bot allows it. */
  async deleteRecording(recordingId: string, signal: AbortSignal) {
    const bot = attendeeBotId.parse(recordingId);
    const response = await this.call(`bots/${bot}/delete_data`, signal, "POST");
    cancelResponseBody(response);
    if (response.ok || response.status === 404) return;
    if (response.status === 400) {
      const actual = await this.fetchBot(bot, signal);
      if (!actual || actual.state === "data_deleted") return;
    }
    throw new Error(`Meeting provider could not remove recording (HTTP ${response.status})`);
  }

  /**
   * A delivery only says which bot changed: its state is read again, so replaying an old one
   * cannot move a meeting backwards.
   */
  verifyWebhook(body: string, headers: Headers) {
    const delivery = verifyAttendeeWebhook(this.config.webhookKey, body, headers);
    const parsed = webhook.safeParse(delivery);
    if (!parsed.success) return "invalid";
    const { trigger, bot_id: botId } = parsed.data;
    if (trigger !== "bot.state_change" || !botId) return "ignored";
    return this.get(botId, AbortSignal.timeout(WEBHOOK_READ_MS)).then(
      (observation) => observation ?? ("ignored" as const),
    );
  }

  private async fetchBot(externalId: string, signal: AbortSignal) {
    const response = await this.call(`bots/${attendeeBotId.parse(externalId)}`, signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    return this.read(response, attendeeBot, signal);
  }

  /** The wall clock time transcript and participant times are counted from. */
  private async recordingStart(botId: string, signal: AbortSignal) {
    const response = await this.call(`bots/${botId}/recording`, signal);
    if (response.status !== 404) {
      const recording = await this.read(response, startOfRecording, signal);
      if (recording.start_timestamp_ms != null) return recording.start_timestamp_ms;
    } else cancelResponseBody(response);
    // Without a recording file, the time the bot was allowed to record.
    const bot = await this.fetchBot(botId, signal);
    const started =
      bot?.events?.find(({ type }) => type === "recording_permission_granted") ??
      bot?.events?.find(({ type }) => type === "joined_meeting");
    return started?.created_at.getTime();
  }

  private async pages<T>(path: string, row: z.ZodType<T>, signal: AbortSignal) {
    const page = z.object({ next: z.string().nullish(), results: z.array(row) });
    const rows: T[] = [];
    let cursor: string | null = null;
    for (let index = 0; index < MAX_PAGES; index++) {
      const query: string = cursor ? `?${new URLSearchParams({ cursor })}` : "";
      const response: Response = await this.call(`${path}${query}`, signal);
      const result: z.infer<typeof page> = await this.read(response, page, signal);
      rows.push(...result.results);
      cursor = result.next ? (URL.parse(result.next)?.searchParams.get("cursor") ?? null) : null;
      if (!cursor) return { rows, complete: true };
    }
    return { rows, complete: false };
  }

  private observe(
    bot: AttendeeBot,
    sessionId = bot.metadata?.meetingSessionId,
  ): MeetingObservation {
    const times = bot.events?.map(({ created_at }) => created_at.getTime()) ?? [];
    return {
      externalId: bot.id,
      sessionId,
      scheduleDigest: bot.metadata?.scheduleDigest,
      occurredAt: new Date(Math.max(0, ...times)),
      ...statusFor(bot),
    };
  }

  private call(path: string, signal: AbortSignal, method = "GET", body?: unknown) {
    return callAttendee(this.config, path, signal, method, body);
  }

  private read<T>(
    response: Response,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    maxBytes?: number,
  ) {
    return readAttendee(response, schema, signal, maxBytes);
  }
}

function statusFor(bot: AttendeeBot): Pick<MeetingObservation, "status" | "error" | "recordingId"> {
  switch (bot.state) {
    case "joining":
      return { status: "joining" };
    case "waiting_room":
      return { status: "waiting" };
    case "joined_not_recording":
    case "joined_recording":
    case "joined_recording_paused":
    case "joining_breakout_room":
    case "leaving_breakout_room":
      return { status: "joined" };
    case "joined_recording_permission_denied":
      return { status: "failed", error: "capture" };
    case "post_processing":
      return { status: "processing" };
    case "data_deleted":
      return { status: "ended" };
    case "ended":
    case "fatal_error":
      return finishedStatus(bot);
    default:
      // `ready`, `scheduled`, `staged`, `leaving` and states added later say nothing yet.
      return {};
  }
}

function finishedStatus(
  bot: AttendeeBot,
): Pick<MeetingObservation, "status" | "error" | "recordingId"> {
  const captured = [bot.recording_state, bot.transcription_state].some(
    (state) => state && state !== "not_started",
  );
  // A bot that crashed keeps what it captured, so that is imported and deleted like any other.
  if (captured) return { status: "processing", recordingId: bot.id };
  const events = bot.events ?? [];
  const happened = (type: string) => events.some((event) => event.type === type);
  const reason = (subType: string) => events.some((event) => event.sub_type === subType);
  // A bot told to leave before it was in the call did what was asked.
  if (reason("leave_requested_before_bot_joined")) return { status: "ended" };
  if (reason("request_to_join_denied") || reason("waiting_room_timeout_exceeded")) {
    return { status: "failed", error: "admission" };
  }
  if (bot.state === "fatal_error") return { status: "failed", error: "join" };
  if (happened("joined_meeting") || happened("leave_requested")) return { status: "ended" };
  return { status: "failed", error: happened("put_in_waiting_room") ? "admission" : "join" };
}
