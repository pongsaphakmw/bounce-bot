import { t } from "@lingui/core/macro";
import type { GoalPauseReason } from "@rakazo/contracts";

/** A paused goal where it is already named, as in the bot panel's Goals list. */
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
