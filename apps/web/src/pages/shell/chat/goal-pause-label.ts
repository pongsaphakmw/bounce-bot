import { t } from "@lingui/core/macro";
import type { GoalPauseReason } from "@rakazo/contracts";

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
    case null:
    case undefined:
      return t`Goal paused`;
  }
}

/** The same, where the goal is already named, as in the bot panel's Goals list. */
export function pausedLabel(reason: GoalPauseReason | null | undefined) {
  switch (reason) {
    case "turn_limit":
      return t`Paused: turn limit`;
    case "no_progress":
      return t`Paused: no progress`;
    case "stopped":
      return t`Paused: stopped`;
    case "waiting_on_you":
      return t`Paused: waiting on you`;
    case "run_failed":
      return t`Paused: run failed`;
    case "check_unavailable":
      return t`Paused: check unavailable`;
    case "impossible":
      return t`Paused: not possible`;
    case "spend_limit":
      return t`Paused: spending limit`;
    case null:
    case undefined:
      return t`Paused`;
  }
}
