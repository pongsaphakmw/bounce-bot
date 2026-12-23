import { ClientError, meetingPlatformNames } from "@rakazo/core";
import { googleMeetLink } from "../providers/meeting-link/google-meet/google-meet-link.js";
import { microsoftTeamsLink } from "../providers/meeting-link/microsoft-teams/microsoft-teams-link.js";
import { zoomMeetingLink } from "../providers/meeting-link/zoom/zoom-link.js";

const meetingLinkRecognizers = [googleMeetLink, zoomMeetingLink, microsoftTeamsLink];
const supportedPlatforms = new Intl.ListFormat("en", { type: "disjunction" }).format(
  Object.values(meetingPlatformNames),
);

export function parseMeetingUrl(input: string) {
  const url = URL.parse(input.trim());
  if (url?.protocol === "https:" && !url.username && !url.password && !url.port) {
    for (const recognize of meetingLinkRecognizers) {
      const meeting = recognize(url);
      if (meeting) return meeting;
    }
  }
  throw new ClientError("BAD_REQUEST", `Enter a valid ${supportedPlatforms} link.`);
}

export function isMeetingLink(candidate: string) {
  try {
    parseMeetingUrl(candidate);
    return true;
  } catch (error) {
    if (error instanceof ClientError) return false;
    throw error;
  }
}

const URL_PATTERN = /https:\/\/[^\s<>"'\\]+/giu;

/**
 * The first supported meeting link of a calendar event: a field that holds only a link, else a
 * link inside free text such as the location or notes.
 */
export function findMeetingLink(
  links: readonly string[],
  texts: readonly string[],
  matches: (candidate: string) => boolean = isMeetingLink,
) {
  for (const field of links) {
    const url = field.trim();
    if (/^https:\/\/\S+$/iu.test(url) && matches(url)) return url;
  }
  for (const text of texts) {
    for (const [raw] of text.matchAll(URL_PATTERN)) {
      const candidate = raw.replace(/[).,;:!?\]}>]+$/u, "");
      if (matches(candidate)) return candidate;
    }
  }
  return null;
}
