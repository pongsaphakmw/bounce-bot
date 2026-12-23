import { i18n } from "@lingui/core";
import { ph, plural, t } from "@lingui/core/macro";
import type {
  GoalPauseReason,
  RoutineRun,
  RunActivityRow,
  RunOutcome,
  RunOutcomeKind,
} from "@rakazo/contracts";
import { formatShortHistoryDate, routineRunLateness } from "@rakazo/core";
import { activityNoteMessages, activityPreviewText } from "./activity-preview.js";
import { runStatusMessages } from "./run-status.js";

/** "5m ago" for the last week, then a short date in `locale`. */
export function formatRelativeTime(iso: string, locale: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);
  if (seconds < 60) return t`just now`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t`${ph({ count: minutes })}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t`${ph({ count: hours })}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return t`${ph({ count: days })}d ago`;
  return formatShortHistoryDate(date, now, locale);
}

/** "Started 2h late" for a scheduled run that started well after its time; else undefined. */
export function routineRunLateLabel(run: RoutineRun): string | undefined {
  const late = routineRunLateness(run);
  if (!late) return undefined;
  if (late.unit === "minutes") return t`Started ${ph({ count: late.count })}m late`;
  if (late.unit === "hours") return t`Started ${ph({ count: late.count })}h late`;
  return t`Started ${ph({ count: late.count })}d late`;
}

export function runStatusLabel(status: RunActivityRow["status"]): string {
  const message = runStatusMessages[status];
  if (!message) return status;
  return i18n.locale ? i18n._(message) : message.message;
}

/** What a paused goal says, with the reason when there is one. */
export function goalPausedLabel(reason: GoalPauseReason | null | undefined) {
  switch (reason) {
    case "turn_limit":
      return t`Goal paused: turn limit`;
    case "no_progress":
      return t`Goal paused: no progress`;
    case "stopped":
      return t`Goal paused: stopped`;
    case "waiting_on_you":
      return t`Goal paused: waiting on you`;
    case "run_failed":
      return t`Goal paused: run failed`;
    case "check_unavailable":
      return t`Goal paused: check unavailable`;
    case "impossible":
      return t`Goal paused: not possible`;
    case "spend_limit":
      return t`Goal paused: spending limit`;
    default:
      return t`Goal paused`;
  }
}

/** The line a run row shows in place of its status, or nothing for an outcome unknown here. */
export function runOutcomeLabel(outcome: RunOutcome | undefined): string | undefined {
  if (!outcome) return undefined;
  switch (outcome.kind as RunOutcomeKind) {
    case "needs_input":
      return runStatusLabel("waiting_input");
    case "needs_takeover":
      return runStatusLabel("waiting_takeover");
    case "skipped":
      return plural(outcome.count ?? 1, { one: "Skipped # step", other: "Skipped # steps" });
    case "stuck":
      return t`Stuck`;
    case "tool_cap":
      return t`Stopped at tool limit`;
    case "spend_limit":
      return t`Stopped at spending limit`;
    case "no_reply":
      return t`No reply`;
    case "goal_paused":
      return goalPausedLabel(outcome.pauseReason as GoalPauseReason | undefined);
    default:
      return undefined;
  }
}

/** The preview's notes on a run, for a row whose own label hides the preview. */
export function activityNoteLabels(run: RunActivityRow): string[] {
  return activityNoteMessages(run).map((message) =>
    i18n.locale ? i18n._(message) : message.message,
  );
}

/** What a run is about: its prompt, or who sent the agent message that started it. */
export function activityPreview(run: RunActivityRow): string {
  return activityPreviewText(
    run,
    i18n.locale ? (message, values) => i18n._({ ...message, values }) : undefined,
  );
}
