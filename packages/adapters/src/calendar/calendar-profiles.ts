import type { CalendarToolProfile, ConnectorTool } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { googleCalendarProfile } from "../providers/calendar/google-calendar/google-calendar-profile.js";

type ListedTools = readonly { name: string; inputSchema?: unknown }[];

/** The kinds of calendar server this deployment knows. A provider folder adds its profile here. */
export const CALENDAR_PROFILES: readonly CalendarToolProfile[] = [googleCalendarProfile];

export function matchCalendarProfile(
  tools: ListedTools,
  profiles: readonly CalendarToolProfile[] = CALENDAR_PROFILES,
): CalendarToolProfile | undefined {
  return profiles.find((profile) => profile.matches(tools));
}

/**
 * What a fresh tool list says about a server, ready for its health write: the matched profile's
 * id, `null` when none fits, `undefined` when matching itself failed so the stored answer stays.
 * Never throws: it runs where a failure would hide the server's tools from bot runs.
 */
export function matchedCalendarProfileId(
  tools: ListedTools,
  profiles: readonly CalendarToolProfile[] = CALENDAR_PROFILES,
): string | null | undefined {
  try {
    return matchCalendarProfile(tools, profiles)?.id ?? null;
  } catch (error) {
    getLogger().error("calendar profile match failed", error);
    return undefined;
  }
}

/** What a profile knows of a listed server's own tools; nothing for a server of no known kind. */
export function calendarToolFields(
  profileId: string | null | undefined,
  toolName: string,
  profiles?: readonly CalendarToolProfile[],
): Pick<ConnectorTool, "readBack" | "outcome"> {
  const { readBacks = {}, outcomes = {} } =
    (profileId && calendarProfileById(profileId, profiles)) || {};
  return {
    ...(Object.hasOwn(readBacks, toolName) ? { readBack: readBacks[toolName] } : {}),
    ...(Object.hasOwn(outcomes, toolName) ? { outcome: outcomes[toolName] } : {}),
  };
}

/** The profile a server's row names, if this deployment still knows it. */
export function calendarProfileById(
  id: string,
  profiles: readonly CalendarToolProfile[] = CALENDAR_PROFILES,
): CalendarToolProfile | undefined {
  return profiles.find((profile) => profile.id === id);
}
