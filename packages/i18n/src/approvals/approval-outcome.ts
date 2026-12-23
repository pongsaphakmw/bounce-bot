import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import type {
  ApprovalCardOutcome,
  ApprovalOutcomeAction,
  ApprovalOutcomeTime,
} from "@rakazo/contracts";
import { localTimezone, sameTimeZone, timeZonePlace } from "@rakazo/core";

/** Names past these are counted: a longer list pushes the card's buttons off a phone's screen. */
const NAMES_SHOWN = 3;

/**
 * What approving a card does, as its settled row says it. Plain text, never Markdown. Undefined
 * for a card without an outcome, or with one from a newer server; its `text` is shown then.
 */
export function approvalOutcomeLabel(
  outcome: ApprovalCardOutcome | undefined,
  locale = i18n.locale || "en",
): string | undefined {
  return outcome && actionLabel(outcome.action, locale);
}

/** The same as a question, for a card that waits for its answer. */
export function approvalOutcomeTitle(
  outcome: ApprovalCardOutcome | undefined,
  locale?: string,
): string | undefined {
  const action = approvalOutcomeLabel(outcome, locale);
  return action && t`${action}?`;
}

/** The quieter line under the title: the connected app's tool, or that it can't be undone. */
export function approvalOutcomeNote(outcome: ApprovalCardOutcome | undefined): string | undefined {
  return outcome?.permanent ? t`This can't be undone.` : outcome?.tool;
}

function actionLabel(action: ApprovalOutcomeAction, locale: string): string | undefined {
  switch (action.kind) {
    case "send_email": {
      const { count } = action;
      const people = nameList(action.to);
      return t`${plural(count, { one: "Send an email", other: "Send # emails" })} to ${people}`;
    }
    case "draft_email": {
      const people = nameList(action.to);
      return t`Save a draft email to ${people} in Mail`;
    }
    case "delete_email": {
      const { count } = action;
      return t`${plural(count, { one: "Delete an email", other: "Delete # emails" })} from this bot’s inbox`;
    }
    case "claim_email_name": {
      const name = isolated(action.name);
      return t`Make “${name}” this bot’s email name`;
    }
    case "send_message": {
      const { app, count } = action;
      const places = nameList(action.to);
      return t`${plural(count, { one: "Send a message", other: "Send # messages" })} to ${places} in ${app}`;
    }
    case "publish_post": {
      const { app, count } = action;
      return t`${plural(count, { one: "Publish a post", other: "Publish # posts" })} on ${app}`;
    }
    case "create_event": {
      const title = isolated(action.title);
      const time = timeLabel(action.when, locale);
      const guests = action.guests && nameList(action.guests);
      if (action.repeats)
        return guests
          ? t`Create the repeating event “${title}” from ${time} with ${guests}`
          : t`Create the repeating event “${title}” from ${time}`;
      return guests
        ? t`Create the event “${title}” on ${time} with ${guests}`
        : t`Create the event “${title}” on ${time}`;
    }
    case "create_reminder": {
      const title = isolated(action.title);
      const time = action.when && timeLabel(action.when, locale);
      return time
        ? t`Create the reminder “${title}” for ${time}`
        : t`Create the reminder “${title}”`;
    }
    case "create_note": {
      const title = isolated(action.title);
      return t`Create the note “${title}”`;
    }
    case "delete": {
      const name = isolated(action.name);
      switch (action.what) {
        case "credential":
          return t`Delete the saved credential “${name}”`;
        case "shared_memory":
          return t`Delete “${name}” from shared memory`;
        case "skill":
          return t`Delete the skill “${name}”`;
        case "mcp_server":
          return t`Remove the MCP server “${name}”`;
      }
      return undefined;
    }
    case "archive_bot": {
      const name = isolated(action.name);
      return t`Archive the bot “${name}”`;
    }
    case "request_site": {
      const { site } = action;
      const name = isolated(action.credential);
      return t`Send a request to ${site} with the saved credential “${name}”`;
    }
    case "create_media":
      return action.media === "video" ? t`Create a video` : t`Create an image`;
    case "start_coding_agent": {
      const { repository } = action;
      return repository ? t`Start a coding agent on ${repository}` : t`Start a coding agent`;
    }
    case "send_feedback":
      return action.report === "bug"
        ? t`Send a bug report to the people who run this server`
        : t`Send feedback to the people who run this server`;
  }
}

/** Keeps a name in the other writing direction from reordering the words around it. */
function isolated(name: string): string {
  return `\u2068${name}\u2069`;
}

function nameList(all: readonly string[]): string {
  const names = all.slice(0, NAMES_SHOWN).map(isolated).join(", ");
  const more = all.length - NAMES_SHOWN;
  return more > 0 ? t`${names} and ${more} more` : names;
}

/** A clock time in its own zone, which is named only where the reader's differs. */
function timeLabel({ start, end, timeZone }: ApprovalOutcomeTime, locale: string): string {
  const times = [start, ...(end ? [end] : [])].map((time) =>
    new Intl.DateTimeFormat(locale, {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      ...(time.includes("T") ? { hour: "numeric", minute: "2-digit" } : {}),
      // The value is already the wall clock to show.
      timeZone: "UTC",
    }).format(new Date(time.includes("T") ? `${time}Z` : time)),
  );
  const range = times.join(" – ");
  if (!timeZone || sameTimeZone(timeZone, localTimezone())) return range;
  const place = timeZonePlace(timeZone);
  return t`${range} (${place} time)`;
}
