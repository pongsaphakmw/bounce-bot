import { createHash } from "node:crypto";
import type { CreateMeetingReservation, MeetingJoinRequest } from "@rakazo/adapter-kit";
import { MeetingCalendarScheduleRejected, RetryJobLaterError } from "@rakazo/adapter-kit";
import { cancelResponseBody } from "@rakazo/core";
import { checkReservationRetry } from "../../../meetings/meeting-reservation-retry.js";
import type { AttendeeConnection } from "./attendee-api.js";
import { attendeeBot, callAttendee, readAttendee } from "./attendee-api.js";
import type { AttendeeBotSettings } from "./attendee-config.js";
import { attendeeFixedDigest, buildAttendeeBotConfig } from "./attendee-config.js";
import type { AttendeeMeetingProvider } from "./attendee-meeting.js";

/** Attendee refuses a join time in the past, so a meeting starting now is joined at once. */
const JOIN_NOW_MS = 15_000;

/**
 * Attendee bots reserved ahead of a meeting, one per Rakazo meeting session, found again through
 * the session as their deduplication key.
 */
export class AttendeeScheduledBots {
  constructor(
    private readonly options: AttendeeConnection &
      AttendeeBotSettings & {
        meeting: Pick<AttendeeMeetingProvider, "findBot" | "leave" | "removeScheduled">;
      },
  ) {}

  async schedule(
    request: MeetingJoinRequest,
    joinAt: Date,
    signal: AbortSignal,
    createOnce?: CreateMeetingReservation,
  ) {
    const config = buildAttendeeBotConfig(request, this.options);
    const fixedDigest = attendeeFixedDigest(config);
    const scheduleDigest = createHash("sha256")
      .update(JSON.stringify([config, joinAt.toISOString()]))
      .digest("hex");
    const metadata = { ...config.metadata, scheduleDigest, fixedDigest };
    const later = joinAt.getTime() > Date.now() + JOIN_NOW_MS;
    const body = { ...config, metadata, ...(later && { join_at: joinAt.toISOString() }) };
    const found = await this.options.meeting.findBot(request.sessionId, signal);
    if (
      found &&
      ["post_processing", "ended", "fatal_error", "data_deleted"].includes(found.state)
    ) {
      throw new MeetingCalendarScheduleRejected(
        "The scheduled participant is no longer available.",
      );
    }
    if (found?.metadata?.scheduleDigest === scheduleDigest) return found.id;
    let existing: string | undefined;
    if (found) {
      existing = found.id;
      // A bot already being launched keeps its booking; it can still be told to leave.
      if (found.state !== "scheduled") throw this.keptBooking();
      if (found.metadata?.fixedDigest === fixedDigest && later) {
        const response = await callAttendee(this.options, `bots/${found.id}`, signal, "PATCH", {
          meeting_url: config.meeting_url,
          bot_name: config.bot_name,
          join_at: joinAt.toISOString(),
          metadata,
        });
        cancelResponseBody(response);
        if (response.ok) return found.id;
        if (response.status === 400) throw this.keptBooking();
        if (response.status !== 404) this.raise(response);
      } else if (!(await this.options.meeting.removeScheduled(found.id, signal))) {
        // The camera page and other settings are fixed at creation, so the bot is replaced.
        throw this.keptBooking();
      }
    }
    const create = () => this.create(body, request.sessionId, signal);
    return createOnce ? createOnce(create, existing) : create();
  }

  async cancel(
    sessionId: string,
    externalId: string | null,
    signal: AbortSignal,
    pendingUntil?: Date,
  ) {
    const id = externalId ?? (await this.options.meeting.findBot(sessionId, signal))?.id;
    if (!id) {
      if (pendingUntil && pendingUntil.getTime() > Date.now()) throw new RetryJobLaterError(30_000);
      return;
    }
    await this.options.meeting.leave(id, signal, { scheduled: true });
  }

  private async create(body: unknown, sessionId: string, signal: AbortSignal) {
    const response = await callAttendee(this.options, "bots", signal, "POST", body);
    if (!response.ok) {
      cancelResponseBody(response);
      if (response.status === 400) {
        // Also the answer when an earlier create for this session got through.
        const existing = await this.options.meeting.findBot(sessionId, signal);
        if (existing?.state === "scheduled" || existing?.state === "staged") return existing.id;
        throw new MeetingCalendarScheduleRejected("The provider rejected the scheduled meeting.");
      }
      this.raise(response);
    }
    return (await readAttendee(response, attendeeBot.pick({ id: true }), signal)).id;
  }

  private keptBooking() {
    return new MeetingCalendarScheduleRejected("The provider rejected the meeting update.", true);
  }

  private raise(response: Response): never {
    checkReservationRetry(response);
    throw new Error(`Meeting provider returned HTTP ${response.status}.`);
  }
}
