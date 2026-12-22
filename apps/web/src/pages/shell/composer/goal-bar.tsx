import { useLingui } from "@lingui/react/macro";
import type { ThreadGoal } from "@rakazo/contracts";
import { parseSpendLimit, spendLimitText } from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { Play, Square, Target, X } from "lucide-react";
import { useState } from "react";
import { IconTooltip } from "../../../components/IconTooltip";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { goalPausedLabel } from "../chat/goal-pause-label";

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
  // The new limit being typed; null while none is asked for.
  const [typed, setTyped] = useState<string | null>(null);
  const change = useSave({
    save: (input: { action: "resume" | "clear"; botId: string; limitCents?: number }, client) =>
      input.action === "clear"
        ? client.goals.clear({ botId: input.botId })
        : client.goals.resume({ botId: input.botId, limitCents: input.limitCents }),
    stale: (input) => [queries.threads.get.queryKey({ input: { botId: input.botId } })],
    onSaved: () => setTyped(null),
  });
  const stopLabel = t`Stop goal`;
  const resumeLabel = t`Resume goal`;
  const clearLabel = t`Clear goal`;
  const paused = goal.status === "paused";
  // A goal that reached its limit goes on only with a higher one, asked for on the same line.
  const reached = paused && goal.pauseReason === "spend_limit" ? (goal.limitCents ?? 0) : null;
  const limitCents = parseSpendLimit(typed ?? "") ?? 0;
  const oldLimit = `$${spendLimitText(reached ?? 0)}`;
  const limitLabel = t`New limit, above ${oldLimit}`;
  const asking = reached !== null && typed !== null;
  // Beside a field, a cross reads as leaving it, so then it must not clear the goal.
  const crossLabel = asking ? t`Cancel` : clearLabel;
  const resume = () => {
    if (reached === null) change.run({ action: "resume", botId });
    else if (typed === null) setTyped("");
    else if (limitCents > reached) change.run({ action: "resume", botId, limitCents });
  };
  return (
    <div
      data-testid="goal-bar"
      className="pointer-events-auto bg-background px-3 pb-2 md:px-[max(1.5rem,calc((100%_-_60rem)/2))]"
    >
      <div className="flex min-w-0 items-center gap-1.5 ps-3.5 text-body-sm text-muted-foreground">
        <Target size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
        {asking ? (
          <Input
            autoFocus
            size="sm"
            className="min-w-0 flex-1"
            inputMode="decimal"
            aria-label={limitLabel}
            placeholder={limitLabel}
            value={typed}
            disabled={change.pending}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") resume();
              if (event.key === "Escape") setTyped(null);
            }}
          />
        ) : (
          <span
            dir="auto"
            title={goal.condition}
            className="min-w-0 flex-1 truncate text-foreground"
          >
            {goal.condition}
          </span>
        )}
        {change.error ? (
          <span role="alert" className="shrink-0 text-destructive">
            {errorText(change.error, t`Could not update goal`)}
          </span>
        ) : asking ? null : (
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
              disabled={change.pending || (asking && limitCents <= reached)}
              onClick={resume}
            >
              <Play strokeWidth={1.8} />
            </Button>
          </IconTooltip>
        ) : null}
        {goal.mine ? (
          <IconTooltip label={crossLabel}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={crossLabel}
              disabled={change.pending}
              onClick={() => (asking ? setTyped(null) : change.run({ action: "clear", botId }))}
            >
              <X strokeWidth={1.8} />
            </Button>
          </IconTooltip>
        ) : null}
      </div>
    </div>
  );
}
