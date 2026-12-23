import type { GoalEventChange, GoalPauseReason, ThreadGoal } from "@rakazo/contracts";
import { GOAL_MAX_TURNS } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { HOLDS_CHAT } from "../runs/chat-holding-runs.js";
import { appendEventInTransaction } from "../threads/events.js";
import { createThreadMessageInTransaction } from "../threads/messages.js";

/** The columns every goal step reads. */
export const goalSelect = {
  id: true,
  spaceId: true,
  botId: true,
  threadId: true,
  userId: true,
  sourceMessageId: true,
  condition: true,
  verifyCommand: true,
  status: true,
  pauseReason: true,
  turns: true,
  maxTurns: true,
  limitCents: true,
  idleTurns: true,
  checkFailureFingerprint: true,
  checkFailureRepeats: true,
  lastReason: true,
  criteria: true,
  evaluatedRunId: true,
  createdAt: true,
} as const;
export type GoalRow = Prisma.GoalGetPayload<{ select: typeof goalSelect }>;

/**
 * Goals in a chat the reader can open now: a shared bot's own chat, or their own chat with a
 * private one. A goal left in a chat its bot's mode hides is nobody's to read until it is shown.
 */
export function readableGoalWhere(readerUserId: string): Prisma.GoalWhereInput {
  return {
    OR: [
      { thread: { memberUserId: null }, bot: { conversationMode: { not: "private" } } },
      { thread: { memberUserId: readerUserId }, bot: { conversationMode: "private" } },
    ],
  };
}

type GoalChat = Pick<GoalRow, "spaceId" | "botId" | "threadId">;

/** The goal as a client reads it; `mine` says whether the reader may resume, replace or clear it. */
export function threadGoal(goal: GoalRow, readerUserId: string): ThreadGoal {
  return {
    id: goal.id,
    condition: goal.condition,
    verifyCommand: goal.verifyCommand,
    status: goal.status === "paused" ? "paused" : "active",
    pauseReason: (goal.pauseReason as GoalPauseReason | null) ?? null,
    turns: goal.turns,
    maxTurns: goal.maxTurns,
    limitCents: goal.limitCents,
    mine: goal.userId === readerUserId,
  };
}

/**
 * The small row a goal change leaves in its chat: a system message with one `goal_event` block.
 * It has no text, so the model never reads it. Returns the event seq to notify clients with.
 */
async function postGoalEvent(
  tx: Prisma.TransactionClient,
  chat: GoalChat,
  event: { change: GoalEventChange; turns?: number; pauseReason?: GoalPauseReason },
): Promise<number> {
  const blocks = [{ kind: "goal_event" as const, ...event }];
  const message = await createThreadMessageInTransaction(tx, {
    threadId: chat.threadId,
    botId: chat.botId,
    role: "system",
    blocks,
  });
  const created = await appendEventInTransaction(tx, {
    spaceId: chat.spaceId,
    threadId: chat.threadId,
    botId: chat.botId,
    type: "thread.message.created",
    payload: { messageId: message.id, role: "system", blocks },
  });
  return created.seq;
}

/**
 * Sets how much the whole goal may spend, or null for no limit. The turns under way count toward
 * it, and each later turn checks it before every model call. The caller holds the thread lock.
 */
export async function setGoalLimit(
  tx: Prisma.TransactionClient,
  goal: Pick<GoalRow, "id" | "botId" | "threadId">,
  limitCents: number | null,
) {
  const limitedGoalId = limitCents === null ? null : goal.id;
  await tx.goal.update({ where: { id: goal.id }, data: { limitCents } });
  await tx.thread.update({ where: { id: goal.threadId }, data: { limitedGoalId } });
  if (limitedGoalId)
    await tx.run.updateMany({
      where: {
        threadId: goal.threadId,
        botId: goal.botId,
        status: { in: [...ACTIVE_RUN_STATUSES] },
        ...HOLDS_CHAT,
      },
      data: { limitedGoalId },
    });
}

/** Forgets the limit of a goal that is gone, so later runs in the chat no longer look for it. */
async function forgetGoalLimit(tx: Prisma.TransactionClient, threadId: string) {
  await tx.thread.updateMany({
    where: { id: threadId, limitedGoalId: { not: null } },
    data: { limitedGoalId: null },
  });
}

/** Sets the chat's goal, replacing one already there. The caller holds the thread lock. */
export async function setGoal(
  tx: Prisma.TransactionClient,
  input: GoalChat & {
    userId: string;
    sourceMessageId: string | null;
    condition: string;
    verifyCommand?: string;
    limitCents?: number;
    setBy: "user" | "bot";
    maxTurns: number;
  },
): Promise<{ goal: GoalRow; seq: number }> {
  await tx.goal.deleteMany({ where: { threadId: input.threadId } });
  await forgetGoalLimit(tx, input.threadId);
  const goal = await tx.goal.create({
    data: {
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      userId: input.userId,
      sourceMessageId: input.sourceMessageId,
      condition: input.condition,
      verifyCommand: input.verifyCommand ?? null,
      setBy: input.setBy,
      maxTurns: input.maxTurns,
    },
    select: goalSelect,
  });
  if (input.limitCents) await setGoalLimit(tx, goal, input.limitCents);
  return {
    goal: { ...goal, limitCents: input.limitCents ?? null },
    seq: await postGoalEvent(tx, input, { change: "set" }),
  };
}

/**
 * Gives a goal with a spending limit new words in place of a new goal, which would start without
 * the limit and with nothing spent. The caller holds the thread lock.
 */
export async function rewordGoal(
  tx: Prisma.TransactionClient,
  goal: GoalRow,
  input: { sourceMessageId: string | null; condition: string; verifyCommand?: string },
): Promise<number> {
  await tx.goal.update({
    where: { id: goal.id },
    data: {
      sourceMessageId: input.sourceMessageId,
      condition: input.condition,
      verifyCommand: input.verifyCommand ?? null,
      setBy: "bot",
      status: "active",
      pauseReason: null,
      idleTurns: 0,
      checkFailureFingerprint: null,
      checkFailureRepeats: 0,
      lastReason: null,
      maxTurns: goal.turns + GOAL_MAX_TURNS,
    },
  });
  return postGoalEvent(tx, goal, { change: "set" });
}

/** Stops the goal advancing while keeping it set. Returns null when it was not active. */
export async function pauseGoal(
  tx: Prisma.TransactionClient,
  goal: GoalChat & { id: string; turns: number },
  reason: GoalPauseReason,
  lastReason?: string,
): Promise<number | null> {
  const paused = await tx.goal.updateMany({
    where: { id: goal.id, status: "active" },
    data: { status: "paused", pauseReason: reason },
  });
  if (paused.count !== 1) return null;
  if (lastReason !== undefined)
    await tx.goal.update({ where: { id: goal.id }, data: { lastReason } });
  return postGoalEvent(tx, goal, { change: "paused", pauseReason: reason, turns: goal.turns });
}

/**
 * Makes a paused goal active again with a full set of turns ahead of it. The count goes on from
 * where it stopped, so every turn of one goal keeps its own number.
 */
export async function resumeGoal(
  tx: Prisma.TransactionClient,
  goal: GoalChat & { id: string; turns: number },
): Promise<number | null> {
  const resumed = await tx.goal.updateMany({
    where: { id: goal.id, status: "paused" },
    data: {
      status: "active",
      pauseReason: null,
      idleTurns: 0,
      checkFailureRepeats: 0,
      maxTurns: goal.turns + GOAL_MAX_TURNS,
    },
  });
  return resumed.count === 1 ? postGoalEvent(tx, goal, { change: "resumed" }) : null;
}

/** Removes the goal and says why in the chat: met, or cleared by its owner. */
export async function endGoal(
  tx: Prisma.TransactionClient,
  goal: GoalChat & { id: string; turns: number },
  change: "met" | "cleared",
): Promise<number | null> {
  const removed = await tx.goal.deleteMany({ where: { id: goal.id } });
  if (removed.count !== 1) return null;
  await forgetGoalLimit(tx, goal.threadId);
  return postGoalEvent(tx, goal, { change, ...(change === "met" ? { turns: goal.turns } : {}) });
}
