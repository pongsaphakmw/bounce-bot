import type { GoalPauseReason, GoalProgress, GoalState } from "@rakazo/contracts";
import { WORKING_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  conversationRunsWhere,
  readableGoalWhere,
  safeIsSpaceOwner,
  visibleBotWhere,
} from "@rakazo/db";
import { createdByWhere } from "../bots/child-bots.js";
import type { WorkPlanResult } from "../tasks/work-plan.js";
import { severalCriteria } from "./goal-criteria.js";
import { findStalledGoals, GOAL_STALLED_AFTER_MS, goalChatRunsWhere } from "./goal-sweep.js";

/** A stuck goal is what the list is looked at for, so it comes first. */
const STATE_ORDER: Record<GoalState, number> = { stalled: 0, working: 1, waiting: 2, paused: 3 };

/** The bots whose chats this person may open now. */
export async function openBotsWhere(
  prisma: PrismaClient,
  reader: { spaceId: string; userId: string },
): Promise<Prisma.BotWhereInput> {
  const spaceOwner = await safeIsSpaceOwner(prisma, reader);
  return {
    spaceId: reader.spaceId,
    archivedAt: null,
    AND: [visibleBotWhere(reader.userId, spaceOwner)],
  };
}

/**
 * The goals a bot's panel shows, each with where it stands: the one in the bot's own chat, then
 * those in the chats of the bots it created, stuck ones first, then working, waiting and paused,
 * each most recently active first. Only bots the reader
 * may open are looked at.
 */
export async function listGoalProgress(
  prisma: PrismaClient,
  reader: { spaceId: string; userId: string },
  botId: string,
  now = new Date(),
): Promise<GoalProgress[]> {
  const bots = await prisma.bot.findMany({
    where: {
      ...(await openBotsWhere(prisma, reader)),
      OR: [{ id: botId }, createdByWhere({ botId, spaceId: reader.spaceId })],
    },
    select: { id: true, name: true },
  });
  const goals = await prisma.goal.findMany({
    where: { botId: { in: bots.map((bot) => bot.id) }, ...readableGoalWhere(reader.userId) },
    select: {
      id: true,
      botId: true,
      threadId: true,
      condition: true,
      status: true,
      pauseReason: true,
      turns: true,
      maxTurns: true,
      planDone: true,
      planTotal: true,
      planStep: true,
      criteria: true,
      updatedAt: true,
    },
  });
  if (goals.length === 0) return [];
  const [state, latestRuns] = await Promise.all([
    goalStates(prisma, goals, now),
    Promise.all(
      goals.map((goal) =>
        prisma.run.findFirst({
          where: conversationRunsWhere(goal.threadId),
          orderBy: { updatedAt: "desc" },
          select: { updatedAt: true },
        }),
      ),
    ),
  ]);
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const rows = goals.map((goal, index) => {
    const lastRun = latestRuns[index]?.updatedAt;
    const lastActivity = lastRun && lastRun > goal.updatedAt ? lastRun : goal.updatedAt;
    const criteria = severalCriteria(goal);
    return {
      id: goal.id,
      botId: goal.botId,
      botName: names.get(goal.botId) ?? "",
      condition: goal.condition,
      state: state(goal),
      pauseReason:
        goal.status === "paused" ? ((goal.pauseReason as GoalPauseReason | null) ?? null) : null,
      turns: goal.turns,
      maxTurns: goal.maxTurns,
      plan: goal.planTotal
        ? { done: goal.planDone ?? 0, total: goal.planTotal, step: goal.planStep }
        : null,
      criteria: criteria && {
        met: criteria.filter((criterion) => criterion.met).length,
        total: criteria.length,
      },
      lastActivityAt: lastActivity.toISOString(),
    } satisfies GoalProgress;
  });
  return rows.sort(
    (a, b) =>
      Number(b.botId === botId) - Number(a.botId === botId) ||
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      b.lastActivityAt.localeCompare(a.lastActivityAt),
  );
}

type GoalStanding = { id: string; threadId: string; status: string };

/** Reads where each of these goals stands; the function it returns answers for each. */
export async function goalStates(
  prisma: PrismaClient,
  goals: readonly GoalStanding[],
  now: Date,
): Promise<(goal: GoalStanding) => GoalState> {
  const active = goals.filter((goal) => goal.status === "active");
  const [working, stalled] = active.length
    ? await Promise.all([
        prisma.thread.findMany({
          where: {
            id: { in: active.map((goal) => goal.threadId) },
            ...goalChatRunsWhere(WORKING_RUN_STATUSES),
          },
          select: { id: true },
        }),
        findStalledGoals(prisma, new Date(now.getTime() - GOAL_STALLED_AFTER_MS), {
          id: { in: active.map((goal) => goal.id) },
        }),
      ])
    : [[], []];
  const workingChats = new Set(working.map((thread) => thread.id));
  const stalledIds = new Set(stalled.map((goal) => goal.id));
  return (goal) =>
    goal.status === "paused"
      ? "paused"
      : workingChats.has(goal.threadId)
        ? "working"
        : stalledIds.has(goal.id)
          ? "stalled"
          : "waiting";
}

/**
 * Keeps the latest work plan of a chat with an active goal on the goal, so the goal's progress
 * shows outside the turn. Only the goal owner's turns count: another member's plan in the same
 * chat is other work.
 */
export async function recordGoalPlan(
  deps: { prisma: PrismaClient; events: Pick<ThreadEvents, "publishSpaceChange"> },
  run: { spaceId: string; threadId: string; userId: string },
  plan: WorkPlanResult,
): Promise<void> {
  const goal = await deps.prisma.goal.findUnique({
    where: { threadId: run.threadId },
    select: { id: true, status: true, userId: true },
  });
  if (goal?.status !== "active" || goal.userId !== run.userId) return;
  const saved = await deps.prisma.goal.updateMany({
    where: { id: goal.id, status: "active" },
    data: { planDone: plan.done, planTotal: plan.total, planStep: plan.open[0] ?? null },
  });
  if (saved.count > 0) await deps.events.publishSpaceChange?.(run.spaceId, "goals");
}
