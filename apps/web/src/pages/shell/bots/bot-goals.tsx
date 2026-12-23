import { Trans, useLingui } from "@lingui/react/macro";
import type { GoalProgress } from "@rakazo/contracts";
import { displayName } from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { Target } from "lucide-react";
import { useState } from "react";
import { formatRelativeTime } from "../../../lib/locale/relative-time";
import { useSpaceQueries } from "../../../lib/query/query";
import { PanelSection } from "./bot-settings-sections";
import { GoalActivityDialog } from "./goal-activity-dialog";
import { goalStateLabel } from "./goal-state-label";

/**
 * The goals of this bot's chat and of the chats of the bots it created, with where each stands.
 * Nothing shows while there are none. A row opens the goal's activity log.
 */
export function BotGoals({
  botId,
  onOpenChat,
}: {
  botId: string;
  onOpenChat?: (botId: string) => void;
}) {
  const queries = useSpaceQueries();
  const goals = useQuery(queries.goals.list.queryOptions({ input: { botId } })).data;
  const [openId, setOpenId] = useState<string | null>(null);
  if (!goals?.length) return null;
  return (
    <PanelSection label={<Trans>Goals</Trans>}>
      <ul>
        {goals.map((goal) => (
          <li key={goal.id}>
            <GoalRow goal={goal} other={goal.botId !== botId} onOpen={() => setOpenId(goal.id)} />
          </li>
        ))}
      </ul>
      <GoalActivityDialog
        goal={goals.find((goal) => goal.id === openId) ?? null}
        onClose={() => setOpenId(null)}
        onOpenChat={(chatBotId) => {
          setOpenId(null);
          onOpenChat?.(chatBotId);
        }}
      />
    </PanelSection>
  );
}

function GoalRow({
  goal,
  other,
  onOpen,
}: {
  goal: GoalProgress;
  /** In the chat of another bot, which the row then names. */
  other: boolean;
  onOpen: () => void;
}) {
  const { t } = useLingui();
  const state = goalStateLabel(goal);
  const { plan, criteria } = goal;
  const progress = plan?.step
    ? t`Step ${plan.done + 1} of ${plan.total}: ${plan.step}`
    : criteria
      ? t`${criteria.met} of ${criteria.total} met`
      : t`Turn ${goal.turns} of ${goal.maxTurns}`;
  return (
    <button
      type="button"
      data-state={goal.state}
      onClick={onOpen}
      className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Target
        size={16}
        strokeWidth={1.6}
        aria-hidden="true"
        className="shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body text-foreground" dir="auto">
          {goal.condition}
        </span>
        <span className="flex min-w-0 gap-x-2 text-body-sm text-muted-foreground/80">
          {other ? <span className="shrink-0">{displayName(goal.botName, t`Bot`)}</span> : null}
          <span className={`shrink-0 ${goal.state === "stalled" ? "text-warning" : ""}`}>
            {state}
          </span>
          <span className="min-w-0 truncate" dir="auto">
            {progress}
          </span>
          {goal.state === "working" ? null : (
            <span className="shrink-0">{formatRelativeTime(goal.lastActivityAt)}</span>
          )}
        </span>
      </span>
    </button>
  );
}
