import type {
  GoalActivity,
  GoalActivityCall,
  GoalActivityCursor,
  GoalActivityEntry,
  GoalCriterionProgress,
  GoalPauseReason,
  RunStatus,
} from "@rakazo/contracts";
import { GOAL_ACTIVITY_PAGE_SIZE, sliceGraphemes } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { GoalRow, Prisma, PrismaClient } from "@rakazo/db";
import { readableGoalWhere, storedMessageBlocks } from "@rakazo/db";
import { parsedToolHistory } from "../runs/assembly/reply-context.js";
import { messageBlocksText } from "../runs/assembly/run-replies.prompt.js";
import { triggerHoldsTransientProgress } from "../runs/lifecycle/run-progress.js";
import { goalRunTurn } from "./goal-advance.js";
import { replyCalls } from "./goal-calls.js";
import type { GoalEvidenceRef } from "./goal-criteria.js";
import { severalCriteria } from "./goal-criteria.js";
import { goalStates, openBotsWhere } from "./goal-progress.js";
import { answeredQuestions } from "./goal-transcript.js";

/** The start of a message shown as what met a criterion. */
const QUOTE_MAX_LENGTH = 200;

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
      criteria: true,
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
  const [state, criteria, rows] = await Promise.all([
    goalStates(prisma, [goal], now),
    shownCriteria(prisma, goal),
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
    own.push(...replyCalls(storedMessageBlocks(reply), history).map((call) => call.line));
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
      criteria,
    },
    // Newest first. At the same moment, a run is newer than the goal change that started it.
    entries: entries.sort((a, b) => b.at.localeCompare(a.at)),
    nextCursor: oldest && last ? { id: last.id, createdAt: last.createdAt.toISOString() } : null,
  };
}

/**
 * The goal's criteria with what showed each, when it has several. A call reads as it does in the
 * log, so nothing a tool returned reaches a reader here either. What is gone from the chat since
 * the check is left out.
 */
async function shownCriteria(
  prisma: PrismaClient,
  goal: Pick<GoalRow, "id" | "threadId" | "condition" | "verifyCommand" | "criteria">,
): Promise<GoalCriterionProgress[] | null> {
  const criteria = severalCriteria(goal);
  if (!criteria) return null;
  const ids = criteria.flatMap(({ evidence }) =>
    evidence.flatMap((ref) => (ref.kind === "check" ? [] : [ref.messageId])),
  );
  const messages = ids.length
    ? await prisma.message.findMany({
        where: { id: { in: ids }, threadId: goal.threadId },
        select: { id: true, role: true, runId: true, blocks: true, toolHistory: true },
      })
    : [];
  const runs = await prisma.run.findMany({
    where: { id: { in: messages.flatMap((message) => message.runId ?? []) } },
    select: { id: true, trigger: true },
  });
  const triggers = new Map(runs.map((run) => [run.id, run.trigger]));
  const byId = new Map(messages.map((message) => [message.id, message]));
  const shown = (ref: GoalEvidenceRef): GoalCriterionProgress["evidence"] => {
    if (ref.kind === "check") {
      const command = goal.verifyCommand;
      if (!command) return [];
      const outcome = "succeeded" as const;
      return [
        { kind: "call", call: { name: command, activity: command, command, outcome, count: 1 } },
      ];
    }
    const message = byId.get(ref.messageId);
    if (!message) return [];
    const blocks = storedMessageBlocks(message);
    if (ref.kind !== "call") {
      // In a message of the bot's, its text or what its owner answered there.
      const words =
        message.role === "user" || ref.kind === "reply"
          ? messageBlocksText(blocks)
          : answeredQuestions(blocks)
              .map((one) => `${one.question}\n${one.answer}`)
              .join("\n");
      const text = sliceGraphemes(words.trim(), QUOTE_MAX_LENGTH);
      return text ? [{ kind: "message", text }] : [];
    }
    const line = replyCalls(blocks, parsedToolHistory(message.toolHistory))[ref.call]?.line;
    if (!line) return [];
    // A run that showed no activity while it ran shows none here either.
    const trigger = message.runId && triggers.get(message.runId);
    const hidden = !trigger || triggerHoldsTransientProgress(trigger);
    return [{ kind: "call", call: hidden ? { ...line, activity: null, command: null } : line }];
  };
  return criteria.map(({ text, met, evidence }) => ({
    text: text.trim(),
    met,
    evidence: evidence.flatMap(shown),
  }));
}
