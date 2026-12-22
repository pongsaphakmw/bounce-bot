import { GOAL_MAX_TURNS, spendLimitText } from "@rakazo/contracts";
import type { GoalCommand } from "@rakazo/core";
import { ClientError, parseGoalCommand } from "@rakazo/core";
import type { GoalRow, Prisma } from "@rakazo/db";
import {
  assertCanChangeBot,
  endGoal,
  goalSelect,
  IsolationError,
  pauseGoal,
  resumeGoal,
  setGoal,
  setGoalLimit,
} from "@rakazo/db";
import { goalCommandReplyPrompt, goalKickoffPrompt } from "./goal.prompt.js";

const INVALID_REASONS: Record<Extract<GoalCommand, { kind: "invalid" }>["reason"], string> = {
  no_condition: "A goal needs a condition to reach.",
  condition_too_long: "The goal's condition is too long.",
  verify_too_long: "The goal's check command is too long.",
  limit_invalid: "The goal's limit must be an amount in dollars, such as limit: 5.",
};
const NOT_THE_OWNER = "This chat's goal was set by someone else, and only they can change it.";
const CANNOT_EDIT = "Only people who can edit this bot can set a goal with a check command.";
const NO_COMPUTER = "A goal with a check command needs a bot that has a computer.";
const SIDE_CHAT = "Goals work only in the bot's main chat, not in a side chat.";

interface GoalCommandInput {
  spaceId: string;
  botId: string;
  threadId: string;
  /** Who sent the message. */
  userId: string;
  /** The message, which a goal it sets answers to. */
  messageId: string;
}

/**
 * Why a goal cannot be set here, or null: someone else's goal stands, or the check command has no
 * computer to run on or needs the right to edit the bot, as a routine's does.
 */
export async function goalSetRefusal(
  tx: Prisma.TransactionClient,
  input: Pick<GoalCommandInput, "spaceId" | "botId" | "userId">,
  goal: Pick<GoalRow, "userId"> | null,
  verifyCommand: string | undefined,
): Promise<string | null> {
  if (goal && goal.userId !== input.userId) return NOT_THE_OWNER;
  if (!verifyCommand) return null;
  const bot = await tx.bot.findUnique({
    where: { id: input.botId },
    select: {
      id: true,
      userId: true,
      conversationMode: true,
      access: true,
      spaceRole: true,
      computerId: true,
    },
  });
  if (!bot?.computerId) return NO_COMPUTER;
  try {
    await assertCanChangeBot(tx, input, bot, { ignorePrivateMode: true });
    return null;
  } catch (error) {
    if (error instanceof ClientError || error instanceof IsolationError) return CANNOT_EDIT;
    throw error;
  }
}

/** Why a paused goal cannot go on yet, or null: it reached its limit and has no higher one. */
export function goalResumeRefusal(
  goal: Pick<GoalRow, "pauseReason" | "limitCents">,
  limitCents: number | undefined,
): string | null {
  const reached = goal.limitCents ?? 0;
  if (goal.pauseReason !== "spend_limit" || (limitCents ?? 0) > reached) return null;
  return `This goal reached its spending limit of $${spendLimitText(reached)}. It resumes only with a higher one: /goal resume, then a last line such as limit: ${spendLimitText(reached * 2)}.`;
}

/**
 * Applies a message that is a `/goal` command, or a bare "stop" sent while a goal waits between
 * its turns, in the transaction that stores the message. Returns the task the message's turn
 * starts with in place of its text: the goal to work on, or what to tell the user about the
 * command. Undefined for any other message. The caller holds the thread lock.
 */
export async function applyGoalMessage(
  tx: Prisma.TransactionClient,
  input: GoalCommandInput & {
    text: string;
    stopWord: boolean;
    activeRuns: number;
    sideChat: boolean;
  },
): Promise<string | undefined> {
  const command = parseGoalCommand(input.text);
  if (!command && !input.stopWord) return undefined;
  const goal = await tx.goal.findUnique({
    where: { threadId: input.threadId },
    select: goalSelect,
  });
  if (!command) {
    // Nothing is running between a goal's turns, so "stop" has only the goal to stop.
    if (input.activeRuns > 0 || !goal || (await pauseGoal(tx, goal, "stopped")) === null)
      return undefined;
    return goalCommandReplyPrompt({ kind: "stopped" });
  }
  const refused = (reason: string) => goalCommandReplyPrompt({ kind: "refused", reason });
  if (input.sideChat) return refused(SIDE_CHAT);
  if (command.kind === "invalid") return refused(INVALID_REASONS[command.reason]);
  if (command.kind === "set") {
    const refusal = await goalSetRefusal(tx, input, goal, command.verifyCommand);
    if (refusal) return refused(refusal);
    await setGoal(tx, {
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      userId: input.userId,
      sourceMessageId: input.messageId,
      condition: command.condition,
      verifyCommand: command.verifyCommand,
      limitCents: command.limitCents,
      setBy: "user",
      maxTurns: GOAL_MAX_TURNS,
    });
    return goalKickoffPrompt(command);
  }
  if (!goal) return goalCommandReplyPrompt({ kind: "none" });
  if (command.kind === "status")
    return goalCommandReplyPrompt({
      kind: "status",
      condition: goal.condition,
      turns: goal.turns,
      maxTurns: goal.maxTurns,
      paused: goal.status === "paused",
      note: goal.lastReason,
    });
  if (goal.userId !== input.userId) return refused(NOT_THE_OWNER);
  if (command.kind === "clear") {
    await endGoal(tx, goal, "cleared");
    return goalCommandReplyPrompt({ kind: "cleared" });
  }
  const refusal = goalResumeRefusal(goal, command.limitCents);
  if (refusal) return refused(refusal);
  if (command.limitCents) await setGoalLimit(tx, goal, command.limitCents);
  await resumeGoal(tx, goal);
  return goalKickoffPrompt(goal, { resumed: true });
}
