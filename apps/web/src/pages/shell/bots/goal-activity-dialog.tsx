import { Trans, useLingui } from "@lingui/react/macro";
import type {
  GoalActivityCall,
  GoalActivityCursor,
  GoalActivityEntry,
  GoalCriterionProgress,
  GoalProgress,
  ToolCallOutcome,
} from "@rakazo/contracts";
import { runStatusLabel } from "@rakazo/i18n/activity";
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Disclosure,
} from "@rakazo/ui-web";
import { useInfiniteQuery } from "@tanstack/react-query";
import { SquareTerminal } from "lucide-react";
import { formatRelativeTime } from "../../../lib/locale/relative-time";
import { useSpaceQueries } from "../../../lib/query/query";
import { errorCode, errorText } from "../../../lib/query/user-error";
import { goalEventLabel } from "../chat/goal-event-row";
import { goalStateLabel } from "./goal-state-label";

/**
 * A goal's activity log: the goal, then what happened in its chat since it was set, newest first.
 * Closed while `goal` is null, as it is once the goal is gone from the panel.
 */
export function GoalActivityDialog({
  goal,
  onClose,
  onOpenChat,
}: {
  goal: GoalProgress | null;
  onClose: () => void;
  onOpenChat: (botId: string) => void;
}) {
  return (
    <Dialog
      open={goal !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {goal ? <GoalActivity goal={goal} onOpenChat={() => onOpenChat(goal.botId)} /> : null}
    </Dialog>
  );
}

function GoalActivity({ goal, onOpenChat }: { goal: GoalProgress; onOpenChat: () => void }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const activity = useInfiniteQuery(
    queries.goals.activity.infiniteOptions({
      input: (before: GoalActivityCursor | null) => ({
        goalId: goal.id,
        ...(before ? { before } : {}),
      }),
      initialPageParam: null as GoalActivityCursor | null,
      getNextPageParam: (page) => page.nextCursor,
    }),
  );
  const pages = activity.data?.pages;
  const current = pages?.[0]?.goal;
  const entries = pages?.flatMap((page) => page.entries);
  // A goal met or cleared meanwhile leaves the panel, which closes this.
  const failed = activity.isError && errorCode(activity.error) !== "NOT_FOUND";
  const state = current ?? goal;
  return (
    <DialogContent size="md" data-testid="goal-activity">
      <DialogHeader className="gap-1.5 border-b px-6 pt-5 pe-14 pb-4">
        {/* Its criteria repeat it in full below. */}
        <DialogTitle
          dir="auto"
          className={`break-words ${goal.criteria ? "line-clamp-1" : "line-clamp-3"}`}
        >
          {goal.condition}
        </DialogTitle>
        <p className="flex flex-wrap gap-x-2 text-body-sm text-muted-foreground">
          <span className={state.state === "stalled" ? "text-warning" : ""}>
            {goalStateLabel(state)}
          </span>
          <span>{t`Turn ${state.turns} of ${state.maxTurns}`}</span>
        </p>
        {current?.verifyCommand ? (
          <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <SquareTerminal size={14} strokeWidth={1.6} aria-hidden="true" className="shrink-0" />
            <code className="min-w-0 truncate font-mono text-label" title={current.verifyCommand}>
              {current.verifyCommand}
            </code>
          </p>
        ) : null}
        {current?.lastReason ? (
          <p dir="auto" className="line-clamp-3 text-body-sm text-muted-foreground">
            {current.lastReason}
          </p>
        ) : null}
      </DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-3">
        {failed ? (
          <p role="alert" className="text-body-sm text-destructive">
            {errorText(activity.error)}
          </p>
        ) : null}
        {current?.criteria ? (
          <ul data-testid="goal-criteria" className="mb-1 flex flex-col gap-1.5 border-b pb-3">
            {current.criteria.map((criterion, index) => (
              <CriterionRow key={index} criterion={criterion} />
            ))}
          </ul>
        ) : null}
        {entries ? (
          <ol className="flex flex-col">
            {entries.map((entry) => (
              <EntryRow key={entry.id} entry={entry} />
            ))}
          </ol>
        ) : null}
        {activity.hasNextPage ? (
          <Button
            variant="text"
            size="sm"
            disabled={activity.isFetchingNextPage}
            onClick={() => void activity.fetchNextPage()}
            className="mt-1 font-normal"
          >
            <Trans>Load more</Trans>
          </Button>
        ) : null}
      </div>
      <div className="flex justify-end border-t px-6 py-3">
        <Button data-testid="goal-open-chat" onClick={onOpenChat}>
          <Trans>Open chat</Trans>
        </Button>
      </div>
    </DialogContent>
  );
}

function EntryRow({ entry }: { entry: GoalActivityEntry }) {
  const { i18n, t } = useLingui();
  const time = (
    <time
      dateTime={entry.at}
      title={new Date(entry.at).toLocaleString(i18n.locale || "en")}
      className="shrink-0 tabular-nums"
    >
      {formatRelativeTime(entry.at)}
    </time>
  );
  if (entry.kind === "event")
    return (
      <li className="flex items-baseline gap-3 border-t py-2 text-body-sm text-muted-foreground first:border-t-0">
        {time}
        <span dir="auto" className="min-w-0 flex-1">
          {goalEventLabel(entry)}
        </span>
      </li>
    );
  return (
    <li data-testid="goal-activity-run" className="border-t py-2 first:border-t-0">
      <div className="flex items-baseline gap-3 text-body-sm text-muted-foreground">
        {time}
        {entry.turn ? <span>{t`Turn ${entry.turn}`}</span> : null}
        <span className={`ms-auto ${entry.status === "failed" ? "text-destructive" : ""}`}>
          {runStatusLabel(entry.status)}
        </span>
      </div>
      {entry.calls.length ? (
        <ul className="mt-1 flex flex-col gap-0.5">
          {entry.calls.map((call, index) => (
            <CallRow key={index} call={call} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function CriterionRow({ criterion }: { criterion: GoalCriterionProgress }) {
  const { t } = useLingui();
  const { text, met, evidence } = criterion;
  const line = (
    <>
      <span
        role="img"
        aria-label={met ? t`Met` : t`Not met`}
        className="w-3 shrink-0 text-label text-muted-foreground"
      >
        {met ? "✓" : "○"}
      </span>
      <span dir="auto" className="min-w-0 flex-1 break-words whitespace-pre-line">
        {text}
      </span>
    </>
  );
  if (evidence.length === 0) return <li className="flex items-baseline gap-2 text-body">{line}</li>;
  return (
    <li className="text-body">
      <Disclosure
        summary={line}
        summaryClassName="w-full items-baseline gap-2 [&>svg]:self-center"
        contentClassName="ps-5"
      >
        <ul className="flex flex-col gap-0.5 pt-1">
          {evidence.map((item, index) =>
            item.kind === "call" ? (
              <CallRow key={index} call={item.call} />
            ) : (
              <li key={index} className="text-body-sm text-foreground/85">
                <q dir="auto" className="line-clamp-3 break-words">
                  {item.text}
                </q>
              </li>
            ),
          )}
        </ul>
      </Disclosure>
    </li>
  );
}

function CallRow({ call }: { call: GoalActivityCall }) {
  const { activity, command } = call;
  // The command is the end of the line the chat showed, set as code.
  const lead =
    activity && command && activity.endsWith(command) ? activity.slice(0, -command.length) : null;
  return (
    <li className="flex min-w-0 items-baseline gap-2 text-body-sm">
      <OutcomeMark outcome={call.outcome} />
      <span dir="auto" className="min-w-0 flex-1 break-words text-foreground/85">
        {lead !== null ? (
          <>
            {lead}
            <code className="font-mono text-label text-foreground">{command}</code>
          </>
        ) : (
          (activity ?? call.name)
        )}
      </span>
      {call.count > 1 ? (
        <span className="shrink-0 text-muted-foreground tabular-nums">×{call.count}</span>
      ) : null}
    </li>
  );
}

function OutcomeMark({ outcome }: { outcome: ToolCallOutcome | null }) {
  const { t } = useLingui();
  const mark = {
    succeeded: { glyph: "✓", label: t`Done`, tone: "text-muted-foreground" },
    failed: { glyph: "✕", label: t`Failed`, tone: "text-destructive" },
    stopped: { glyph: "■", label: t`Stopped`, tone: "text-muted-foreground" },
  } as const;
  if (!outcome)
    return (
      <span aria-hidden="true" className="w-3 shrink-0 text-label text-muted-foreground">
        ○
      </span>
    );
  const { glyph, label, tone } = mark[outcome];
  return (
    <span role="img" aria-label={label} className={`w-3 shrink-0 text-label ${tone}`}>
      {glyph}
    </span>
  );
}
