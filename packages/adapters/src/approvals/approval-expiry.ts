import type { JobPublisher, JobTransaction } from "@rakazo/adapter-kit";
import { approvalExpireJob } from "@rakazo/adapter-kit";
import {
  approvalCardExpires,
  isQuestionAskBlock,
  unattendedApprovalExpireAfterMs,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { STRATEGIC_INITIATIVE_NONCE_PREFIX, storedMessageBlocks } from "@rakazo/db";
import { wakeRun } from "../runs/wakeups/wake-run.js";

/**
 * Schedules the end of an approval card an unattended run posts, in the transaction that pauses
 * the run for it. A run someone is watching keeps its card open until answered.
 */
export async function scheduleApprovalExpiry(
  jobs: JobPublisher,
  tx: JobTransaction,
  card: { trigger: string; runId: string; effectId: string },
  now = Date.now(),
): Promise<void> {
  if (!approvalCardExpires(card.trigger)) return;
  await jobs.enqueueIn(
    tx,
    approvalExpireJob(card.runId, card.effectId, new Date(now + unattendedApprovalExpireAfterMs())),
  );
}

/** The expiry job names a question by its card, where an approval names its effect. */
const QUESTION_PREFIX = "question:";

/**
 * Schedules the end of a question an unattended run asks. A daily check-in is a routine run too,
 * but it asks its person something to answer whenever they return, so it stays open.
 */
export async function scheduleQuestionExpiry(
  jobs: JobPublisher,
  tx: JobTransaction,
  card: { trigger: string; clientNonce: string | null; runId: string; messageId: string },
): Promise<void> {
  if (card.clientNonce?.startsWith(`${STRATEGIC_INITIATIVE_NONCE_PREFIX}:`)) return;
  await scheduleApprovalExpiry(jobs, tx, {
    trigger: card.trigger,
    runId: card.runId,
    effectId: `${QUESTION_PREFIX}${card.messageId}`,
  });
}

/**
 * Ends a card an unattended run posted (see approvalCardExpires) if it is still unanswered: an
 * approval's action is not done, a question stays unanswered, and the run resumes told so.
 */
export async function expireApprovalCard(
  deps: { prisma: PrismaClient; events: ThreadEvents; jobs: JobPublisher },
  input: { runId: string; effectId: string },
): Promise<void> {
  const run = await deps.prisma.run.findUnique({
    where: { id: input.runId },
    select: { status: true, spaceId: true, userId: true },
  });
  if (run?.status !== "waiting_input") return;
  const messages = await deps.prisma.message.findMany({
    where: { runId: input.runId, role: "bot" },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { id: true, threadId: true, blocks: true },
  });
  const questionMessageId = input.effectId.startsWith(QUESTION_PREFIX)
    ? input.effectId.slice(QUESTION_PREFIX.length)
    : undefined;
  const card = messages.find((message) =>
    storedMessageBlocks(message).some(
      (block) =>
        block.kind === "ask" &&
        block.status !== "answered" &&
        (questionMessageId === undefined
          ? block.approvalEffectId === input.effectId
          : message.id === questionMessageId && isQuestionAskBlock(block)),
    ),
  );
  if (!card) return;
  const answered = await deps.events.answerRunInput({
    spaceId: run.spaceId,
    threadId: card.threadId,
    runId: input.runId,
    messageId: card.id,
    answeredByUserId: run.userId,
    answer: questionMessageId === undefined ? "deny" : "",
    expired: true,
  });
  if (answered) await wakeRun(deps.jobs, input.runId);
}
