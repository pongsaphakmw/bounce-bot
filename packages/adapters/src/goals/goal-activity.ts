import type {
  GoalActivity,
  GoalActivityCall,
  GoalActivityCursor,
  GoalActivityEntry,
  GoalPauseReason,
  HistoryToolStep,
  RunStatus,
  ToolCallOutcome,
  ToolStepCall,
} from "@rakazo/contracts";
import { GOAL_ACTIVITY_PAGE_SIZE } from "@rakazo/contracts";
import { ClientError, withToolHistory } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { readableGoalWhere, storedMessageBlocks } from "@rakazo/db";
import { parsedToolHistory } from "../runs/assembly/reply-context.js";
import { triggerHoldsTransientProgress } from "../runs/lifecycle/run-progress.js";
import { goalToolActivity } from "../runtime/pi/tools/tool-activity.js";
import { goalRunTurn } from "./goal-advance.js";
import { goalStates, openBotsWhere } from "./goal-progress.js";

const OUTCOMES = ["succeeded", "failed", "stopped"] as const;

/**
 * A goal with what happened in its chat since it was set, newest first: its own changes, and each
 * run with the tool calls it made, each call with the command, file, page or search it was about.
 * Never a call's full arguments or its results. A page holds `GOAL_ACTIVITY_PAGE_SIZE` runs and the goal's changes
 * between them. Only a goal in a chat the reader may open is found.
 */
export async function loadGoalActivity(
  prisma: PrismaClient,
  reader: { spaceId: string; userId: string },
  input: { goalId: string; before?: GoalActivityCursor },
  now = new Date(),
): Promise<GoalActivity> {
  const goal = await prisma.goal.findFirst({
    where: {
      AND: [
        { id: input.goalId, bot: await openBotsWhere(prisma, reader) },
        readableGoalWhere(reader.userId),
      ],
    },
    select: {
      id: true,
      botId: true,
      threadId: true,
      sourceMessageId: true,
      condition: true,
      verifyCommand: true,
      status: true,
      pauseReason: true,
      turns: true,
      maxTurns: true,
      lastReason: true,
      createdAt: true,
      bot: { select: { name: true } },
    },
  });
  if (!goal) throw new ClientError("NOT_FOUND", "This goal is no longer set.");
  const before = input.before
    ? { id: input.before.id, createdAt: new Date(input.before.createdAt) }
    : undefined;
  const where: Prisma.RunWhereInput = {
    threadId: goal.threadId,
    botId: goal.botId,
    AND: [
      // A goal the bot set began in the turn that set it, which started before the goal did.
      {
        OR: [
          { createdAt: { gte: goal.createdAt } },
          ...(goal.sourceMessageId ? [{ sourceMessageId: goal.sourceMessageId }] : []),
        ],
      },
      ...(before
        ? [
            {
              OR: [
                { createdAt: { lt: before.createdAt } },
                { createdAt: before.createdAt, id: { lt: before.id } },
              ],
            },
          ]
        : []),
    ],
  };
  const [state, rows] = await Promise.all([
    goalStates(prisma, [goal], now),
    prisma.run.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: GOAL_ACTIVITY_PAGE_SIZE + 1,
      select: { id: true, status: true, trigger: true, clientNonce: true, createdAt: true },
    }),
  ]);
  const runs = rows.slice(0, GOAL_ACTIVITY_PAGE_SIZE);
  const oldest = rows.length > GOAL_ACTIVITY_PAGE_SIZE ? runs.at(-1) : undefined;
  // The goal's changes between this page's oldest run and the last page's, never before it was set.
  const from = oldest && oldest.createdAt > goal.createdAt ? oldest.createdAt : goal.createdAt;
  const [events, replies] = await Promise.all([
    prisma.message.findMany({
      where: {
        threadId: goal.threadId,
        role: "system",
        createdAt: { gte: from, ...(before ? { lt: before.createdAt } : {}) },
        blocks: { array_contains: [{ kind: "goal_event" }] },
      },
      orderBy: { seq: "desc" },
      select: { id: true, blocks: true, createdAt: true },
    }),
    runs.length
      ? prisma.message.findMany({
          where: { threadId: goal.threadId, role: "bot", runId: { in: runs.map((run) => run.id) } },
          orderBy: { seq: "asc" },
          select: { id: true, runId: true, blocks: true, toolHistory: true },
        })
      : [],
  ]);
  const shownLive = new Map(
    runs.map((run) => [run.id, !triggerHoldsTransientProgress(run.trigger)]),
  );
  const calls = new Map<string, GoalActivityCall[]>();
  for (const reply of replies) {
    if (!reply.runId) continue;
    // A run that showed no activity while it ran shows none here either.
    const history = shownLive.get(reply.runId) ? parsedToolHistory(reply.toolHistory) : undefined;
    const own = calls.get(reply.runId) ?? [];
    for (const block of withToolHistory(storedMessageBlocks(reply), history))
      if (block.kind === "steps")
        for (const step of block.steps as HistoryToolStep[]) own.push(...stepCalls(step));
    calls.set(reply.runId, own);
  }
  const entries: GoalActivityEntry[] = [
    ...runs.map(
      (run): GoalActivityEntry => ({
        kind: "run",
        id: run.id,
        at: run.createdAt.toISOString(),
        turn: goalRunTurn(goal.id, run.clientNonce),
        status: run.status as RunStatus,
        calls: calls.get(run.id) ?? [],
      }),
    ),
    ...events.flatMap((message): GoalActivityEntry[] =>
      storedMessageBlocks(message).flatMap((block) =>
        block.kind === "goal_event"
          ? [
              {
                kind: "event",
                id: message.id,
                at: message.createdAt.toISOString(),
                change: block.change,
                pauseReason: block.pauseReason ?? null,
                turns: block.turns ?? null,
              },
            ]
          : [],
      ),
    ),
  ];
  const last = runs.at(-1);
  return {
    goal: {
      id: goal.id,
      botId: goal.botId,
      botName: goal.bot.name,
      condition: goal.condition,
      verifyCommand: goal.verifyCommand,
      state: state(goal),
      pauseReason:
        goal.status === "paused" ? ((goal.pauseReason as GoalPauseReason | null) ?? null) : null,
      turns: goal.turns,
      maxTurns: goal.maxTurns,
      lastReason: goal.lastReason,
    },
    // Newest first. At the same moment, a run is newer than the goal change that started it.
    entries: entries.sort((a, b) => b.at.localeCompare(a.at)),
    nextCursor: oldest && last ? { id: last.id, createdAt: last.createdAt.toISOString() } : null,
  };
}

/** A step's calls as the log lists them: each kept call by its activity line, else by name. */
function stepCalls(step: HistoryToolStep): GoalActivityCall[] {
  const { tool, calls, outcomes } = step;
  if (tool && calls?.length === step.count) {
    const ended = keptCallOutcomes(calls, outcomes);
    return calls.map((call, index) => {
      const line = goalToolActivity(tool, callArguments(call));
      return {
        name: step.label,
        activity: line.text,
        command: line.command ?? null,
        outcome: ended[index] ?? null,
        count: 1,
      };
    });
  }
  const byName = (outcome: ToolCallOutcome | null, count: number): GoalActivityCall => ({
    name: step.label,
    activity: null,
    command: null,
    outcome,
    count,
  });
  const ended = OUTCOMES.flatMap((outcome) => {
    const count = outcomes?.[outcome];
    return count ? [byName(outcome, count)] : [];
  });
  const rest = step.count - ended.reduce((sum, call) => sum + call.count, 0);
  return rest > 0 ? [...ended, byName(null, rest)] : ended;
}

/**
 * How each kept call ended. A call keeps only that it failed, and its step counts the rest: the
 * calls a stop cut short are the step's last ones, and the others succeeded.
 */
function keptCallOutcomes(
  calls: readonly ToolStepCall[],
  outcomes: HistoryToolStep["outcomes"],
): (ToolCallOutcome | null)[] {
  let stopped = outcomes?.stopped ?? 0;
  let succeeded = outcomes?.succeeded ?? 0;
  const ended: (ToolCallOutcome | null)[] = [];
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    if (calls[index]?.failed) ended[index] = "failed";
    else if (stopped > 0) {
      ended[index] = "stopped";
      stopped -= 1;
    } else if (succeeded > 0) {
      ended[index] = "succeeded";
      succeeded -= 1;
    } else ended[index] = null;
  }
  return ended;
}

/** A kept call's arguments, which the reply stored as JSON; only its activity line reads them. */
function callArguments(call: ToolStepCall): unknown {
  if (!call.arguments) return {};
  try {
    return JSON.parse(call.arguments);
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}
