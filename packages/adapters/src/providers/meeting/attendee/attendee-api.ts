import { cancelResponseBody, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";

export const attendeeBotId = z.string().regex(/^bot_[A-Za-z0-9]{1,64}$/);
const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

/** Only what the adapter reads; the meeting link Attendee echoes back is never parsed. */
export const attendeeBot = z.object({
  id: attendeeBotId,
  state: z.string(),
  metadata: z
    .object({
      meetingSessionId: z.string().max(128).optional(),
      scheduleDigest: z.string().max(128).optional(),
      fixedDigest: z.string().max(128).optional(),
    })
    .nullish(),
  events: z
    .array(z.object({ type: z.string(), sub_type: z.string().nullish(), created_at: date }))
    .nullish(),
  recording_state: z.string().nullish(),
  transcription_state: z.string().nullish(),
});
export type AttendeeBot = z.infer<typeof attendeeBot>;

export interface AttendeeConnection {
  origin: string;
  apiKey: string;
  fetch?: typeof fetch;
}

/** One authenticated call. Redirects are refused so the key never follows one. */
export function callAttendee(
  connection: AttendeeConnection,
  path: string,
  signal: AbortSignal,
  method = "GET",
  body?: unknown,
) {
  return (connection.fetch ?? fetch)(new URL(`/api/v1/${path}`, connection.origin), {
    method,
    headers: {
      Authorization: `Token ${connection.apiKey}`,
      Accept: "application/json",
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    signal,
    redirect: "error",
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

export async function readAttendee<T>(
  response: Response,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  maxBytes = 2 * 1024 * 1024,
) {
  if (!response.ok) {
    cancelResponseBody(response);
    throw new Error(`Meeting provider returned HTTP ${response.status}`);
  }
  const parsed = schema.safeParse(
    await readBoundedJsonResponse<unknown>(response, maxBytes, signal),
  );
  if (!parsed.success) throw new Error("Meeting provider returned an unexpected response");
  return parsed.data;
}
