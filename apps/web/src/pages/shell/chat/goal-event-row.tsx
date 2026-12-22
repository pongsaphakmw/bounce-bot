import { plural, t } from "@lingui/core/macro";
import type { GoalEventChange, GoalPauseReason, MessageBlock } from "@rakazo/contracts";
import { goalPausedLabel } from "@rakazo/i18n/activity";

type GoalEventBlock = Extract<MessageBlock, { kind: "goal_event" }>;

/** What a goal's change says: in its chat's row, and in the goal's activity log. */
export function goalEventLabel(event: {
  change: GoalEventChange;
  turns?: number | null;
  pauseReason?: GoalPauseReason | null;
}) {
  const turns = event.turns ?? 0;
  switch (event.change) {
    case "set":
      return t`Goal set`;
    case "met":
      return turns > 0
        ? t`${plural(turns, { one: "Goal met after # turn", other: "Goal met after # turns" })}`
        : t`Goal met`;
    case "failed":
      return t`Goal not possible`;
    case "paused":
      return goalPausedLabel(event.pauseReason);
    case "resumed":
      return t`Goal resumed`;
    case "cleared":
      return t`Goal cleared`;
  }
}

/** The one-line chat row for a goal that was set, met, found impossible, paused, resumed or cleared. */
export function GoalEventRow({ block }: { block: GoalEventBlock }) {
  const label = goalEventLabel(block);
  return (
    <div
      data-testid="goal-event-row"
      data-change={block.change}
      className="flex max-w-full justify-center py-0.5 text-body text-muted-foreground"
    >
      <span dir="auto" className="min-w-0 break-words text-center">
        {label}
      </span>
    </div>
  );
}
