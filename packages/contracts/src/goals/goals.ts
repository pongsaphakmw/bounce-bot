import { oc } from "@orpc/contract";
import * as z from "zod";
import { SpendLimitCentsSchema } from "../billing/spend-limit.js";
import { Id, IsoDate, RunStatus } from "../ids.js";
import { botId } from "../rpc/inputs.js";

export const GOAL_CONDITION_MAX_LENGTH = 4_000;
export const GOAL_VERIFY_COMMAND_MAX_LENGTH = 1_000;
/** Turns a goal may take before it pauses and the bot says what is left. */
export const GOAL_MAX_TURNS = 50;

/** Why a goal stopped advancing while it is still set. */
export const GoalPauseReason = z.enum([
  "turn_limit",
  "no_progress",
  "stopped",
  "waiting_on_you",
  "run_failed",
  "check_unavailable",
  "impossible",
  "spend_limit",
]);
export type GoalPauseReason = z.infer<typeof GoalPauseReason>;

/**
 * What a goal row in the chat says happened. `failed` is only in older chats: a goal found
 * impossible now pauses instead.
 */
export const GoalEventChange = z.enum(["set", "met", "failed", "paused", "resumed", "cleared"]);
export type GoalEventChange = z.infer<typeof GoalEventChange>;

/** The goal set in a bot's chat. A goal that is met or cleared is gone. */
export const ThreadGoalSchema = z.object({
  id: Id,
  condition: z.string(),
  verifyCommand: z.string().nullable(),
  status: z.enum(["active", "paused"]),
  pauseReason: GoalPauseReason.nullable(),
  turns: z.number().int().nonnegative(),
  maxTurns: z.number().int().positive(),
  /** The most the whole goal may spend. Absent on older servers. */
  limitCents: SpendLimitCentsSchema.nullable().optional(),
  /** Whether the reader set it: only they can resume, replace or clear it. */
  mine: z.boolean(),
});
export type ThreadGoal = z.infer<typeof ThreadGoalSchema>;

/**
 * Where an active goal stands: a turn or helper is working in its chat, it waits between turns
 * for its check or next turn, or nothing will advance it (stalled). A paused goal says why.
 */
export const GoalState = z.enum(["working", "waiting", "stalled", "paused"]);
export type GoalState = z.infer<typeof GoalState>;

/** A goal as a bot's panel lists it: the bot's own, or one in the chat of a bot it created. */
export const GoalProgressSchema = z.object({
  id: Id,
  botId: Id,
  botName: z.string(),
  condition: z.string(),
  state: GoalState,
  pauseReason: GoalPauseReason.nullable(),
  turns: z.number().int().nonnegative(),
  maxTurns: z.number().int().positive(),
  /** The latest work plan in its chat: steps done, steps in all, and the first step still open. */
  plan: z
    .object({
      done: z.number().int().nonnegative(),
      total: z.number().int().positive(),
      step: z.string().nullable(),
    })
    .nullable(),
  /** Criteria the last check found met. Null for a goal with one, or not checked yet; absent on
   * older servers. */
  criteria: z
    .object({ met: z.number().int().nonnegative(), total: z.number().int().positive() })
    .nullable()
    .optional(),
  /** The last change to the goal or run in its chat. */
  lastActivityAt: z.string(),
});
export type GoalProgress = z.infer<typeof GoalProgressSchema>;

/** Runs a goal's activity log reads at a time. */
export const GOAL_ACTIVITY_PAGE_SIZE = 30;

/** The oldest run of the page read last; the next page starts just before it. */
const GoalActivityCursorSchema = z.object({ id: Id, createdAt: IsoDate });
export type GoalActivityCursor = z.infer<typeof GoalActivityCursorSchema>;

export const ToolCallOutcome = z.enum(["succeeded", "failed", "stopped"]);
export type ToolCallOutcome = z.infer<typeof ToolCallOutcome>;

/**
 * A tool call in a goal's activity log, with the line the chat showed while it ran. Calls with no
 * such line (their reply kept no record of them, or their run showed no activity) appear by
 * their tool's name alone, one entry for each way they ended, `count` calls each.
 */
const GoalActivityCallSchema = z.object({
  name: z.string(),
  activity: z.string().nullable(),
  /** The command `activity` ends with, for a call that runs one. */
  command: z.string().nullable(),
  outcome: ToolCallOutcome.nullable(),
  count: z.number().int().positive(),
});
export type GoalActivityCall = z.infer<typeof GoalActivityCallSchema>;

/** One of the parts of a goal's condition that can each hold or fail, as the last check left it. */
const GoalCriterionSchema = z.object({
  /** The person's own words, cut from the condition. */
  text: z.string(),
  met: z.boolean(),
  /** What showed it: a call as the log words it, never what it returned, or a message's start. */
  evidence: z.array(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("call"), call: GoalActivityCallSchema }),
      z.object({ kind: z.literal("message"), text: z.string() }),
    ]),
  ),
});
export type GoalCriterionProgress = z.infer<typeof GoalCriterionSchema>;

const GoalActivityEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("event"),
    id: Id,
    at: IsoDate,
    change: GoalEventChange,
    pauseReason: GoalPauseReason.nullable(),
    turns: z.number().int().nonnegative().nullable(),
  }),
  z.object({
    kind: z.literal("run"),
    id: Id,
    at: IsoDate,
    /** The goal's turn it was; null for a run the goal did not start. */
    turn: z.number().int().positive().nullable(),
    status: RunStatus,
    calls: z.array(GoalActivityCallSchema),
  }),
]);
export type GoalActivityEntry = z.infer<typeof GoalActivityEntrySchema>;

/** A goal with what happened in its chat since it was set, newest first, a page at a time. */
export const GoalActivitySchema = z.object({
  goal: GoalProgressSchema.pick({
    id: true,
    botId: true,
    botName: true,
    condition: true,
    state: true,
    pauseReason: true,
    turns: true,
    maxTurns: true,
  }).extend({
    verifyCommand: z.string().nullable(),
    /** What the last check said is missing. */
    lastReason: z.string().nullable(),
    /** Null for a goal with one, or not checked yet. Absent on older servers. */
    criteria: z.array(GoalCriterionSchema).nullable().optional(),
  }),
  entries: z.array(GoalActivityEntrySchema),
  nextCursor: GoalActivityCursorSchema.nullable(),
});
export type GoalActivity = z.infer<typeof GoalActivitySchema>;

const done = z.object({ ok: z.literal(true) });

/** Stopping a goal is the chat's own Stop (`threads.stop`), which pauses it with the work. */
export const goalsRpc = {
  goals: {
    list: oc.input(botId).output(z.array(GoalProgressSchema)),
    activity: oc
      .input(z.object({ goalId: Id, before: GoalActivityCursorSchema.optional() }))
      .output(GoalActivitySchema),
    /** A goal paused at its spending limit resumes only with a higher one. */
    resume: oc.input(botId.extend({ limitCents: SpendLimitCentsSchema.optional() })).output(done),
    clear: oc.input(botId).output(done),
  },
};
