import { createHash } from "node:crypto";
import type { MeetingJoinRequest } from "@rakazo/adapter-kit";
import { sliceWellFormed } from "@rakazo/core";
import { meetingRecordingNotice } from "../../../meetings/recording-notice.js";

export interface AttendeeBotSettings {
  /** The operator's `MEETING_TRANSCRIPTION`; left out, Attendee picks the transcription. */
  transcription?: Record<string, unknown>;
}

/** Attendee refuses a bot name with characters outside the Basic Multilingual Plane. */
function attendeeBotName(name: string) {
  const plain = [...name]
    .filter((char) => char.codePointAt(0)! <= 0xffff)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return sliceWellFormed(plain, 100) || "Bounce Bot";
}

export function buildAttendeeBotConfig(input: MeetingJoinRequest, settings: AttendeeBotSettings) {
  return {
    meeting_url: input.meetingUrl,
    bot_name: attendeeBotName(input.botName),
    deduplication_key: input.sessionId,
    metadata: { meetingSessionId: input.sessionId },
    bot_chat_message: {
      to: "everyone",
      message: meetingRecordingNotice(Boolean(input.mediaUrl && input.liveVoice)),
    },
    ...(input.mediaUrl && {
      voice_agent_settings: { url: input.mediaUrl },
      // Attendee shows a webpage in Zoom only through Zoom's web client.
      ...(input.platform === "zoom" && { zoom_settings: { sdk: "web" } }),
    }),
    // Only the transcript is imported. Attendee asks a Zoom web client host for permission only
    // when it records a file, so that case keeps one.
    recording_settings: { format: input.platform === "zoom" && input.mediaUrl ? "mp3" : "none" },
    // Attendee has no "nobody joined" timeout, so silence detection starts early instead.
    automatic_leave_settings: {
      waiting_room_timeout_seconds: 180,
      wait_for_host_to_start_meeting_timeout_seconds: 180,
      only_participant_in_meeting_timeout_seconds: 15,
      silence_activate_after_seconds: 180,
      max_uptime_seconds: 2 * 60 * 60,
    },
    ...(settings.transcription && { transcription_settings: settings.transcription }),
  };
}

/** Digest of what Attendee cannot change on a reserved bot: all but link, name and time. */
export function attendeeFixedDigest(config: ReturnType<typeof buildAttendeeBotConfig>) {
  const { meeting_url: _url, bot_name: _name, metadata: _metadata, ...fixed } = config;
  return createHash("sha256").update(JSON.stringify(fixed)).digest("hex");
}
