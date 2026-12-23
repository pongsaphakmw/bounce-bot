import type { CreateMeetingReservation, MeetingJoinRequest } from "@rakazo/adapter-kit";

/** Reserves and releases the meeting participant for a Rakazo session. */
export interface ScheduledMeetingBots {
  schedule(
    request: MeetingJoinRequest,
    joinAt: Date,
    signal: AbortSignal,
    createOnce?: CreateMeetingReservation,
  ): Promise<string>;
  cancel(
    sessionId: string,
    externalId: string | null,
    signal: AbortSignal,
    pendingUntil?: Date,
  ): Promise<void>;
}
