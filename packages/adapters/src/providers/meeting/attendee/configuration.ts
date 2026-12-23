import { AttendeeMeetingProvider } from "./attendee-meeting.js";
import { attendeeWebhookKey } from "./attendee-webhook.js";

export async function configuredAttendeeMeeting(
  source: NodeJS.ProcessEnv,
  useIntegratedCalendar: boolean,
) {
  const origin = attendeeOrigin(source);
  const apiKey = source.MEETING_API_KEY?.trim();
  if (!apiKey) throw new Error("The Attendee meeting provider needs MEETING_API_KEY");
  const webhookKey = attendeeWebhookKey(source.MEETING_WEBHOOK_SECRET?.trim() ?? "");
  if (!webhookKey) {
    throw new Error(
      "The Attendee meeting provider needs MEETING_WEBHOOK_SECRET as shown in the Attendee dashboard",
    );
  }
  const connection = { origin, apiKey, transcription: transcriptionSettings(source) };
  const meeting = new AttendeeMeetingProvider({ ...connection, webhookKey });
  if (!useIntegratedCalendar) {
    const { AttendeeScheduledBots } = await import("./attendee-scheduled-bots.js");
    return { meeting, scheduledBots: new AttendeeScheduledBots({ ...connection, meeting }) };
  }
  if (source.MEETING_CALENDAR_CLIENT_ID?.trim() || source.MEETING_CALENDAR_CLIENT_SECRET?.trim()) {
    throw new Error(
      "Google Calendar is not available with Attendee yet: set MEETING_CALENDAR_PROVIDER=caldav, or remove MEETING_CALENDAR_CLIENT_ID and MEETING_CALENDAR_CLIENT_SECRET",
    );
  }
  return { meeting };
}

/** The API key travels to this address, so plain HTTP needs loopback or the operator's say-so. */
function attendeeOrigin(source: NodeJS.ProcessEnv) {
  const url = URL.parse(source.MEETING_API_URL?.trim() ?? "");
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.href !== `${url.origin}/`
  ) {
    throw new Error("The Attendee meeting provider needs MEETING_API_URL, its origin");
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
  if (url.protocol === "http:" && !loopback && source.MEETING_API_ALLOW_INSECURE_HTTP !== "true") {
    throw new Error("MEETING_API_URL requires HTTPS or MEETING_API_ALLOW_INSECURE_HTTP=true");
  }
  return url.origin;
}

function transcriptionSettings(source: NodeJS.ProcessEnv) {
  const raw = source.MEETING_TRANSCRIPTION?.trim();
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("MEETING_TRANSCRIPTION must be a JSON object");
  }
  return value as Record<string, unknown>;
}
