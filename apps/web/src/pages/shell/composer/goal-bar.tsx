import { useLingui } from "@lingui/react/macro";
import type { ThreadGoal } from "@rakazo/contracts";
import { goalPausedLabel } from "@rakazo/i18n/activity";
import { Button } from "@rakazo/ui-web";
import { Play, Square, Target, X } from "lucide-react";
import { IconTooltip } from "../../../components/IconTooltip";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";

/** A bot chat's goal on one line above the composer, with the controls its person has. */
export function GoalBar({
  goal,
  botId,
  stopDisabled,
  onStop,
}: {
  goal: ThreadGoal;
  botId: string;
  stopDisabled: boolean;
  /** The chat's own Stop, which also pauses the goal. */
  onStop: () => Promise<void>;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const change = useSave({
    save: (input: { action: "resume" | "clear"; botId: string }, client) =>
      client.goals[input.action]({ botId: input.botId }),
    stale: (input) => [queries.threads.get.queryKey({ input: { botId: input.botId } })],
  });
  const stopLabel = t`Stop goal`;
  const resumeLabel = t`Resume goal`;
  const clearLabel = t`Clear goal`;
  const paused = goal.status === "paused";
  return (
    <div
      data-testid="goal-bar"
      className="pointer-events-auto bg-background px-3 pb-2 md:px-[max(1.5rem,calc((100%_-_60rem)/2))]"
    >
      <div className="flex min-w-0 items-center gap-1.5 ps-3.5 text-body-sm text-muted-foreground">
        <Target size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
        <span dir="auto" title={goal.condition} className="min-w-0 flex-1 truncate text-foreground">
          {goal.condition}
        </span>
        {change.error ? (
          <span role="alert" className="shrink-0 text-destructive">
            {errorText(change.error, t`Could not update goal`)}
          </span>
        ) : (
          <span className="shrink-0 whitespace-nowrap">
            {paused ? goalPausedLabel(goal.pauseReason) : t`Turn ${goal.turns} of ${goal.maxTurns}`}
          </span>
        )}
        {paused ? null : (
          <IconTooltip label={stopLabel}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={stopLabel}
              disabled={stopDisabled}
              onClick={() => void onStop()}
            >
              <Square strokeWidth={0} fill="currentColor" />
            </Button>
          </IconTooltip>
        )}
        {paused && goal.mine ? (
          <IconTooltip label={resumeLabel}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={resumeLabel}
              disabled={change.pending}
              onClick={() => change.run({ action: "resume", botId })}
            >
              <Play strokeWidth={1.8} />
            </Button>
          </IconTooltip>
        ) : null}
        {goal.mine ? (
          <IconTooltip label={clearLabel}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={clearLabel}
              disabled={change.pending}
              onClick={() => change.run({ action: "clear", botId })}
            >
              <X strokeWidth={1.8} />
            </Button>
          </IconTooltip>
        ) : null}
      </div>
    </div>
  );
}
