import type {
  MeetingCalendarAccountStore,
  MeetingCalendarProvider,
  MeetingProvider,
} from "@rakazo/adapter-kit";

/** Select transports here; meeting and calendar services receive only their interfaces. */
export async function configuredMeetingProviders(
  source = process.env,
  /** Sealed accounts of the calendars Rakazo reads itself (CalDAV, and Google with Attendee). */
  calendarAccounts?: MeetingCalendarAccountStore,
): Promise<{
  meeting?: MeetingProvider;
  calendar?: MeetingCalendarProvider;
}> {
  const provider = source.MEETING_PROVIDER?.trim();
  if (!provider) return {};
  if (provider === "emulator") {
    if (source.NODE_ENV === "production") throw new Error("The meeting emulator is for local use");
    const [{ MeetingEmulator }, { RecallCalendarEmulator }] = await Promise.all([
      import("../providers/meeting/emulator/meeting-emulator.js"),
      import("../providers/meeting/recall/calendar-emulator.js"),
    ]);
    return { meeting: new MeetingEmulator(), calendar: new RecallCalendarEmulator().provider };
  }
  if (provider !== "recall" && provider !== "attendee") throw new Error("Unknown meeting provider");
  const calendarProvider = source.MEETING_CALENDAR_PROVIDER?.trim() || "google";
  if (calendarProvider !== "google" && calendarProvider !== "caldav") {
    throw new Error("Unknown meeting calendar provider");
  }
  const configured = await configuredMeeting(provider, source, calendarProvider === "google");
  if (!("scheduledBots" in configured) || !configured.scheduledBots) return configured;
  if (!calendarAccounts) throw new Error("The meeting calendar needs account storage");
  if ("googleClient" in configured && configured.googleClient) {
    const { GoogleCalendarProvider } = await import(
      "../providers/meeting/google-calendar/google-calendar-provider.js"
    );
    const calendar = new GoogleCalendarProvider({
      ...configured.googleClient,
      accounts: calendarAccounts,
      bots: configured.scheduledBots,
      participantProvider: configured.meeting.describe().id,
    });
    return { meeting: configured.meeting, calendar };
  }
  const [{ CalDavCalendarProvider }, { createSafeRemoteFetch }] = await Promise.all([
    import("../providers/meeting/caldav/caldav-calendar-provider.js"),
    import("../mcp/remote-mcp.js"),
  ]);
  // Members choose the server, so it gets the same address checks as remote connectors.
  const safeFetch = createSafeRemoteFetch(undefined, undefined, { allowSafeRedirects: "manual" });
  const calendar = new CalDavCalendarProvider({
    accounts: calendarAccounts,
    bots: configured.scheduledBots,
    participantProvider: configured.meeting.describe().id,
    fetch: (url, init) => safeFetch(url, init),
  });
  return { meeting: configured.meeting, calendar };
}

async function configuredMeeting(
  provider: "recall" | "attendee",
  source: NodeJS.ProcessEnv,
  useIntegratedCalendar: boolean,
) {
  if (provider === "attendee") {
    const { configuredAttendeeMeeting } = await import(
      "../providers/meeting/attendee/configuration.js"
    );
    return configuredAttendeeMeeting(source, useIntegratedCalendar);
  }
  const { configuredRecallMeeting } = await import("../providers/meeting/recall/configuration.js");
  return configuredRecallMeeting(source, useIntegratedCalendar);
}

export function configuredMeetingSpaces(provider: MeetingProvider, source = process.env) {
  if (provider.describe().capabilities.offline || source.MEETING_SPACE_IDS?.trim() === "*") {
    return undefined;
  }
  return new Set(
    source.MEETING_SPACE_IDS?.split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}
