import { ph, plural, t } from "@lingui/core/macro";
import type { GoalPauseReason, MessageBlock } from "@rakazo/contracts";

export type GoalEventBlock = Extract<MessageBlock, { kind: "goal_event" }>;

/** Why a goal is paused, worded to follow "Paused:" or "Goal paused:". */
export function goalPauseReasonLabel(reason: GoalPauseReason): string {
  switch (reason) {
    case "turn_limit":
      return t`turn limit`;
    case "no_progress":
      return t`no progress`;
    case "stopped":
      return t`stopped`;
    case "waiting_on_you":
      return t`waiting on you`;
    case "run_failed":
      return t`run failed`;
    case "check_unavailable":
      return t`check unavailable`;
    case "impossible":
      return t`not possible`;
    case "spend_limit":
      return t`spending limit`;
  }
}

/** The words of a goal row in the chat. */
export function goalEventLabel({ change, turns, pauseReason }: GoalEventBlock): string {
  switch (change) {
    case "set":
      return t`Goal set`;
    case "met":
      return turns
        ? t`${plural(turns, { one: "Goal met after # turn", other: "Goal met after # turns" })}`
        : t`Goal met`;
    case "failed":
      return t`Goal not possible`;
    case "paused":
      return pauseReason
        ? t`Goal paused: ${ph({ reason: goalPauseReasonLabel(pauseReason) })}`
        : t`Goal paused`;
    case "resumed":
      return t`Goal resumed`;
    case "cleared":
      return t`Goal cleared`;
  }
}
