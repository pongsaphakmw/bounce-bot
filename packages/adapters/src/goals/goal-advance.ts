import { createHash } from "node:crypto";
import type { AgentRunRequest, BackgroundJobAttempt } from "@rakazo/adapter-kit";
import { goalAdvanceJobKey, RetryJobLaterError } from "@rakazo/adapter-kit";
import type { GoalPauseReason } from "@rakazo/contracts";
import { sliceGraphemes } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  displayName,
  humanizeToolName,
} from "@rakazo/core";
import type { GoalRow, Prisma } from "@rakazo/db";
import {
  accountDeactivated,
  assertBotChatOpen,
  assertSpaceNotPaused,
  ChatMovedError,
  canViewBot,
  endGoal,
  goalSelect,
  HOLDS_CHAT,
  LeaseHeldError,
  loadSpaceContentKeys,
  pauseGoal,
  runAsSystem,
  runAsTenant,
  SpacePausedError,
  spacePaused,
  spaceTakesWork,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withLease,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  CheckCommandRetry,
  CheckCommandUnavailable,
  runCheckCommand,
} from "../computers/computer-check-command.js";
import { protectedComputerLifecycleRefusal } from "../providers/computer/desktop/desktop-command-guard.js";
import { messageBlocksText } from "../runs/assembly/run-replies.prompt.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { notifyRun } from "../runs/lifecycle/run-notifications.js";
import { isLoopGuardStopText } from "../runs/turn/tool-loop.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { WORK_PLAN_TOOL } from "../tasks/work-plan.js";
import type { GoalCheckFailure } from "./goal.prompt.js";
import { goalContinuationPrompt } from "./goal.prompt.js";
import { goalCriteria, severalCriteria, withStandingEvidence } from "./goal-criteria.js";
import type { GoalVerdict } from "./goal-judge.js";
import { GOAL_JUDGE_TIMEOUT_MS, judgeGoal } from "./goal-judge.js";

/** Long enough for a test suite; the routine watch's 60 seconds is not. */
const GOAL_CHECK_TIMEOUT_MS = 10 * 60_000;
/** Goal turns in a row that use no tools before the goal pauses: nothing is being done. */
const IDLE_TURNS_BEFORE_PAUSE = 3;
/** Checks in a row that fail the same way before the goal pauses: the turns change nothing. */
const SAME_CHECK_FAILURES_BEFORE_PAUSE = 3;
/** Keeping the plan up to date is not work toward the goal. */
const WORK_PLAN_STEP = humanizeToolName(WORK_PLAN_TOOL);
const BUSY_COMPUTER_RETRY_MS = 60_000;
const LEASE_TTL_MS = 60_000;

export type GoalDeps = ExecutorDeps & {
  resolveModel: (scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  }) => Promise<AgentRunRequest["model"]>;
};

export function goalRunNonce(goalId: string, turn: number): string {
  return `${goalRunNoncePrefix(goalId)}${turn}`;
}

const goalRunNoncePrefix = (goalId: string) => `goal:${goalId}:`;

/** Which of this goal's turns a run was, or null for a run the goal did not start. */
export function goalRunTurn(goalId: string, clientNonce: string | null): number | null {
  const prefix = goalRunNoncePrefix(goalId);
  if (!clientNonce?.startsWith(prefix)) return null;
  const turn = Number(clientNonce.slice(prefix.length));
  return Number.isSafeInteger(turn) && turn > 0 ? turn : null;
}

/** A turn the harness started for a goal, rather than one a person sent. */
export function isGoalRun(run: { clientNonce?: string | null }): boolean {
  return run.clientNonce?.startsWith("goal:") === true;
}

/** When the backup job fires: after the in-process check has had its whole time budget. */
export function goalAdvanceBackupAt(goal: { verifyCommand: string | null }, now = Date.now()) {
  return new Date(
    now + (goal.verifyCommand ? GOAL_CHECK_TIMEOUT_MS : 0) + GOAL_JUDGE_TIMEOUT_MS + 60_000,
  );
}

/**
 * Checks a chat's goal after one of its turns ended, and either ends the goal, pauses it, or
 * starts the next turn. One process checks at a time: the check command must not run twice.
 * `attempt` is the backup job's try; on its last one a check that still cannot run pauses the goal.
 */
export async function advanceGoal(
  deps: GoalDeps,
  goalId: string,
  runId: string,
  attempt?: BackgroundJobAttempt,
): Promise<void> {
  try {
    await withLease(deps.prisma, `goal:${goalId}`, { ttlMs: LEASE_TTL_MS }, () =>
      advance(deps, goalId, runId, attempt),
    );
  } catch (error) {
    // Another process is checking this goal now; its outcome stands.
    if (!(error instanceof LeaseHeldError)) throw error;
  }
}

async function advance(
  deps: GoalDeps,
  goalId: string,
  runId: string,
  attempt: BackgroundJobAttempt | undefined,
) {
  const goal = await runAsSystem("read a goal to check it", () =>
    deps.prisma.goal.findUnique({ where: { id: goalId }, select: goalSelect }),
  );
  if (goal?.status !== "active" || goal.evaluatedRunId === runId) {
    await deps.jobs.cancel(goalAdvanceJobKey(goalId));
    return;
  }
  await runAsTenant({ spaceId: goal.spaceId, userId: goal.userId }, async () => {
    // A paused Space checks nothing; the backup job holds the check until the Space resumes.
    await assertSpaceNotPaused(deps.prisma, goal.spaceId);
    const outcome = await checkGoal(deps, goal, runId, attempt);
    const next = await settleGoal(deps, goal, runId, outcome);
    await deps.jobs.cancel(goalAdvanceJobKey(goalId));
    for (const seq of next.seqs) await deps.events.notify(goal.threadId, seq);
    if (next.changed) await deps.events.publishSpaceChange?.(goal.spaceId, "goals");
    // A pause changes how the run that just ended reads in Activity.
    if (next.changed && !next.runId) await deps.events.publishSpaceChange?.(goal.spaceId, "runs");
    if (next.runId) await wakeRun(deps.jobs, next.runId);
    if (next.notice) await notifyGoal(deps, goal, runId, next.notice);
  });
}

type GoalOutcome =
  | { kind: "pause"; reason: GoalPauseReason; note?: string }
  | { kind: "wait" }
  | { kind: "verdict"; verdict: GoalVerdict; check?: GoalCheckFailure; usedTools: boolean };

/** What the turn that just ended means for the goal, before anything is written. */
async function checkGoal(
  deps: GoalDeps,
  goal: GoalRow,
  runId: string,
  attempt: BackgroundJobAttempt | undefined,
): Promise<GoalOutcome> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: { status: true, endReason: true },
  });
  if (!run || run.status === "cancelled") return { kind: "wait" };
  // Someone the bot was taken away from has no turns or checks on it, as for their routines.
  if (!(await canViewBot(deps.prisma, goal, goal.botId)))
    return { kind: "pause", reason: "stopped" };
  if (run.status === "failed") return { kind: "pause", reason: "run_failed" };
  if (run.endReason === "goal_spend_limit") return { kind: "pause", reason: "spend_limit" };
  const reply = await deps.prisma.message.findFirst({
    where: { runId, role: "bot" },
    orderBy: { seq: "desc" },
    select: { id: true, blocks: true },
  });
  const blocks = reply ? storedMessageBlocks(reply) : [];
  const text = messageBlocksText(blocks).trim();
  // The turn ended because the bot was stuck; another turn would start in the same place.
  if (run.endReason === "tool_cap" || isLoopGuardStopText(text))
    return { kind: "pause", reason: "no_progress" };
  // A helper still working reports back in a turn of its own, and the goal is checked then.
  const helper = await deps.prisma.run.findFirst({
    where: {
      trigger: BACKGROUND_HELPER_TRIGGER,
      status: { in: [...ACTIVE_RUN_STATUSES] },
      sourceMessage: { threadId: goal.threadId },
    },
    select: { id: true },
  });
  if (helper) return { kind: "wait" };
  const usedTools = blocks.some(
    (block) => block.kind === "steps" && block.steps.some((step) => step.label !== WORK_PLAN_STEP),
  );
  const lastTry = attempt !== undefined && attempt.number >= attempt.max;
  let check: GoalCheckFailure | undefined;
  if (goal.verifyCommand) {
    try {
      const result = await runCheckCommand(
        { ...deps, commandRefusal: protectedComputerLifecycleRefusal },
        goal,
        goal.verifyCommand,
        { timeoutMs: GOAL_CHECK_TIMEOUT_MS, operation: "goal_check" },
      );
      if (result.code !== 0)
        check = { code: result.code, output: `${result.stdout}\n${result.stderr}`.trim() };
    } catch (error) {
      if (error instanceof CheckCommandUnavailable)
        return { kind: "pause", reason: "check_unavailable", note: error.message };
      // A busy computer is not a failed check: the backup job tries again shortly.
      if (error instanceof CheckCommandRetry && !lastTry)
        throw new RetryJobLaterError(BUSY_COMPUTER_RETRY_MS, { cause: error });
      if (error instanceof CheckCommandRetry) return { kind: "pause", reason: "check_unavailable" };
      throw error;
    }
  }
  // A failed check command is the answer; the judge is not asked to disagree with it. A criterion
  // that the command alone had shown is open again.
  if (check) {
    const criteria = goalCriteria(goal);
    const standing = criteria && withStandingEvidence(criteria, (ref) => ref.kind !== "check");
    const verdict = { verdict: "not_met" as const, reason: "", criteria: standing };
    return { kind: "verdict", verdict, check, usedTools };
  }
  try {
    const verdict = await judgeGoal(deps, goal, runId, {
      checkPassed: Boolean(goal.verifyCommand),
    });
    if (!verdict) return { kind: "pause", reason: "spend_limit" };
    return { kind: "verdict", verdict, usedTools };
  } catch (error) {
    if (!lastTry) throw error;
    getLogger().error("goal judge failed", error, { "goal.id": goal.id });
    return { kind: "pause", reason: "check_unavailable" };
  }
}

const NO_ANSWER: GoalVerdict = { verdict: "not_met", reason: "", criteria: null };

interface GoalSettlement {
  seqs: number[];
  /** The goal was written: its turn moved on, or it paused or ended. */
  changed?: true;
  /** The next goal turn to start. */
  runId?: string;
  /** How the goal ended or paused, for one notification in place of each turn's. */
  notice?: "met" | "failed" | "paused";
}

/**
 * Writes the outcome under the thread lock. The goal is read again first: a Stop, a clear, a new
 * goal or a message the owner sent while the check ran wins, and nothing is started over it.
 */
async function settleGoal(
  deps: GoalDeps,
  checked: GoalRow,
  runId: string,
  outcome: GoalOutcome,
): Promise<GoalSettlement> {
  if (outcome.kind === "wait") return { seqs: [] };
  if (await accountDeactivated(deps.prisma, checked.userId)) return { seqs: [] };
  await loadSpaceContentKeys(deps.prisma, checked.spaceId);
  return deps.prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<GoalSettlement> => {
    const takesWork = await spaceTakesWork(tx, checked.spaceId);
    if (!takesWork && (await spacePaused(tx, checked.spaceId))) throw new SpacePausedError();
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${checked.threadId} FOR UPDATE`;
    const current = await tx.goal.findUnique({ where: { id: checked.id }, select: goalSelect });
    if (current?.status !== "active" || current.evaluatedRunId === runId) return { seqs: [] };
    // New words for the goal meanwhile: the answer was about the old ones, so it settles nothing.
    const reworded =
      current.condition !== checked.condition || current.verifyCommand !== checked.verifyCommand;
    const { verdict, check } =
      outcome.kind === "verdict" && !reworded ? outcome : { verdict: NO_ANSWER, check: undefined };
    const goal = await tx.goal.update({
      where: { id: current.id },
      data: {
        evaluatedRunId: runId,
        ...(verdict.criteria ? { criteria: verdict.criteria } : {}),
      },
      select: goalSelect,
    });
    const paused = async (reason: GoalPauseReason, note?: string): Promise<GoalSettlement> => {
      const seq = await pauseGoal(tx, goal, reason, note);
      return {
        seqs: seq === null ? [] : [seq],
        changed: true,
        ...(reason === "stopped" ? {} : { notice: "paused" as const }),
      };
    };
    if (outcome.kind === "pause") return paused(outcome.reason, outcome.note);
    if (verdict.verdict === "met") {
      const seq = await endGoal(tx, goal, "met");
      return { seqs: seq === null ? [] : [seq], changed: true, notice: "met" };
    }
    // The judge can be wrong, so the goal stays for its owner to resume or clear.
    if (verdict.verdict === "impossible")
      return { ...(await paused("impossible", verdict.reason)), notice: "failed" };
    if (verdict.verdict === "needs_user") return paused("waiting_on_you", verdict.reason);
    const turn = goal.turns + 1;
    if (turn > goal.maxTurns) return paused("turn_limit", verdict.reason);
    // Nothing missing, yet nothing that shows it: more turns will not help, its owner's word will.
    const idleTurns = outcome.usedTools && !verdict.unproven ? 0 : goal.idleTurns + 1;
    if (idleTurns >= IDLE_TURNS_BEFORE_PAUSE)
      return paused(verdict.unproven ? "waiting_on_you" : "no_progress", verdict.reason);
    const checkFailureFingerprint = check ? checkFingerprint(check) : null;
    const checkFailureRepeats =
      checkFailureFingerprint === null
        ? 0
        : checkFailureFingerprint === goal.checkFailureFingerprint
          ? goal.checkFailureRepeats + 1
          : 1;
    if (checkFailureRepeats >= SAME_CHECK_FAILURES_BEFORE_PAUSE)
      return paused("no_progress", verdict.reason);
    await tx.goal.update({
      where: { id: goal.id },
      data: {
        turns: turn,
        idleTurns,
        checkFailureFingerprint,
        checkFailureRepeats,
        lastReason: verdict.reason || null,
      },
    });
    // A turn is already under way or waiting in this chat; the goal is checked when it ends.
    const busy = await tx.run.findFirst({
      where: {
        threadId: goal.threadId,
        botId: goal.botId,
        status: { in: [...ACTIVE_RUN_STATUSES] },
        ...HOLDS_CHAT,
      },
      select: { id: true },
    });
    if (busy) return { seqs: [], changed: true };
    const bot = await tx.bot.findUnique({
      where: { id: goal.botId },
      select: { archivedAt: true },
    });
    if (!bot || bot.archivedAt || !takesWork || !(await chatOpen(tx, goal.threadId)))
      return paused("stopped");
    const nextRunId = await startGoalTurn(tx, goal, turn, {
      note: verdict.reason,
      ...(check ? { check } : {}),
    });
    // The message that set the goal is what its turns answer to; without it they have no owner.
    if (!nextRunId) return paused("stopped");
    return { seqs: [], changed: true, runId: nextRunId };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}

/** False once a switch between one shared chat and private ones hid this chat from everyone. */
async function chatOpen(tx: Prisma.TransactionClient, threadId: string): Promise<boolean> {
  try {
    await assertBotChatOpen(tx, threadId);
    return true;
  } catch (error) {
    if (error instanceof ChatMovedError) return false;
    throw error;
  }
}

function checkFingerprint(check: GoalCheckFailure): string {
  return createHash("sha256").update(`${check.code}\n${check.output}`).digest("hex");
}

/**
 * Queues the goal's turn numbered `turn`: a follow-up to the message that set the goal, so it
 * acts for the goal's owner and is reviewed against their own words. Null when that message is
 * gone. The caller holds the thread lock and wakes the run after its commit.
 */
export async function startGoalTurn(
  tx: Prisma.TransactionClient,
  goal: GoalRow,
  turn: number,
  hint: { note?: string | null; check?: GoalCheckFailure } = {},
): Promise<string | null> {
  if (!goal.sourceMessageId) return null;
  const task = await tx.task.create({
    data: {
      spaceId: goal.spaceId,
      botId: goal.botId,
      threadId: goal.threadId,
      userId: goal.userId,
      prompt: goalContinuationPrompt({
        condition: goal.condition,
        turn,
        maxTurns: goal.maxTurns,
        open: severalCriteria(goal)?.flatMap(({ met, text }) => (met ? [] : [text])),
        ...hint,
      }),
      status: "queued",
    },
  });
  const run = await tx.run.create({
    data: {
      spaceId: goal.spaceId,
      botId: goal.botId,
      threadId: goal.threadId,
      taskId: task.id,
      userId: goal.userId,
      status: "queued",
      trigger: "follow_up",
      sourceMessageId: goal.sourceMessageId,
      clientNonce: goalRunNonce(goal.id, turn),
    },
    select: { id: true },
  });
  return run.id;
}

/** One notification when the goal ends or pauses, in place of one per turn. */
async function notifyGoal(
  deps: GoalDeps,
  goal: GoalRow,
  runId: string,
  notice: NonNullable<GoalSettlement["notice"]>,
) {
  const bot = await deps.prisma.bot.findUnique({
    where: { id: goal.botId },
    select: { name: true },
  });
  const name = displayName(bot?.name ?? "", "Bot");
  await notifyRun(
    deps,
    { ...goal, trigger: "follow_up" },
    {
      kind: notice === "met" ? "completion" : "help",
      title:
        notice === "met"
          ? `${name} met the goal`
          : notice === "failed"
            ? `${name} could not meet the goal`
            : `${name} paused the goal`,
      body: sliceGraphemes(goal.condition, 200),
      botId: goal.botId,
      threadId: goal.threadId,
      runId,
    },
  );
}
