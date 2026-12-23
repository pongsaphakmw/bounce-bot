import type {
  MeetingAttendance,
  MeetingPlatform,
  MeetingStatus,
  MeetingTurn,
} from "@rakazo/contracts";
import type { AdapterDescriptor } from "./types.js";

export interface MeetingJoinRequest {
  sessionId: string;
  meetingUrl: string;
  platform: MeetingPlatform;
  botName: string;
  expiresAt: Date;
  mediaUrl?: string;
  /** The media page can process live speech and reply aloud. Disclose this on joining. */
  liveVoice?: boolean;
}

export interface MeetingObservation {
  scheduleDigest?: string;
  externalId: string;
  sessionId?: string;
  status?: MeetingStatus;
  occurredAt: Date;
  recordingId?: string;
  transcriptId?: string;
  error?: "admission" | "capture" | "transcript" | "join";
}

type MeetingWebhookResult = MeetingObservation | "ignored" | "invalid";

export interface MeetingProvider {
  describe(): AdapterDescriptor<{
    platforms: readonly MeetingPlatform[];
    offline?: boolean;
    /** It can say who was in the call, silent attendees included, through `downloadAttendees`. */
    attendees?: boolean;
  }>;
  join(input: MeetingJoinRequest, signal: AbortSignal): Promise<MeetingObservation>;
  find(sessionId: string, signal: AbortSignal): Promise<MeetingObservation | null>;
  get(externalId: string, signal: AbortSignal): Promise<MeetingObservation | null>;
  leave(
    externalId: string,
    signal: AbortSignal,
    options?: { scheduled: boolean },
  ): Promise<MeetingObservation | undefined>;
  /**
   * `failed` says no transcript will ever come, so the meeting fails now. `partial` says parts
   * of it are missing for good: what there is gets imported and marked, and nothing is a failure.
   */
  requestTranscript(
    recordingId: string,
    signal: AbortSignal,
  ): Promise<{ id: string; ready: boolean; failed?: boolean; partial?: boolean }>;
  transcriptReady(transcriptId: string, signal: AbortSignal): Promise<boolean | "partial">;
  downloadTranscript(
    transcriptId: string,
    signal: AbortSignal,
    options?: { selfName?: string },
  ): Promise<MeetingTurn[]>;
  /**
   * Who was in the recorded call, or null when the provider has nothing ready to read. Never
   * invents a name: anyone it cannot name makes it incomplete.
   */
  downloadAttendees?(
    recordingId: string,
    signal: AbortSignal,
    options?: { selfName?: string },
  ): Promise<MeetingAttendance | null>;
  deleteRecording(recordingId: string, signal: AbortSignal): Promise<void>;
  /** A provider may return a promise to read the participant again before answering. */
  verifyWebhook(
    body: string,
    headers: Headers,
  ): MeetingWebhookResult | Promise<MeetingWebhookResult>;
}

/** A definite rejection, so no meeting participant was created by this request. */
export class MeetingJoinRejected extends Error {
  constructor(readonly retryAfterMs?: number) {
    super("Meeting provider refused the join");
  }
}
