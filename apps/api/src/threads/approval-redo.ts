import type { JobPublisher } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { ClientError, QUEUE_HOLDING_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  createThreadMessageInTransaction,
  IsolationError,
  loadMessageAuthor,
  readMessageBlocks,
  runHoldsChat,
  SpaceDeletionInProgressError,
  spaceTakesWork,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  touchGroupUpdatedAt,
  withTransactionRetry,
} from "@rakazo/db";
import { assertTeachingSendAllowed } from "../bots/taught-skills.js";
import { enqueueRunsNeedingContinue } from "./send-receipt.js";
import type { ThreadTarget } from "./thread-target.js";
import { lockAndLoadGroupMembers } from "./thread-target.js";

class NothingSkippedError extends ClientError {
  constructor() {
    super("CONFLICT", "This step can no longer be picked up.");
  }
}

const isExpiredApproval = (block: MessageBlock) =>
  block.kind === "ask" && block.expired === true && Boolean(block.approvalEffectId);

/**
 * Starts a turn for the step an expired approval card skipped, from a new message by the person
 * whose run asked. It approves nothing and runs no saved arguments: the turn is told which step
 * was skipped, and the step asks again. One card starts one turn; a repeat returns it.
 */
export async function redoSkippedStep(
  deps: { prisma: PrismaClient; jobs: JobPublisher; events: ThreadEvents },
  actor: Actor,
  target: ThreadTarget,
  input: { messageId: string; text: string },
) {
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (!(await spaceTakesWork(tx, actor.spaceId))) throw new SpaceDeletionInProgressError();
      const members =
        target.kind === "group" ? await lockAndLoadGroupMembers(tx, actor, target) : undefined;
      // The lock orders two presses; the unique column on the run settles them in the database.
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
      const card = await tx.message.findFirst({
        where: { id: input.messageId, threadId: target.threadId, role: "bot" },
        select: { id: true, blocks: true, runId: true },
      });
      if (!card?.runId) throw new IsolationError();
      const asked = readMessageBlocks(card).blocks.find(isExpiredApproval);
      if (asked?.kind !== "ask") throw new NothingSkippedError();
      // Only the person whose run asked could answer the card, so only they can pick it up.
      const effect = await tx.externalEffect.findFirst({
        where: {
          id: asked.approvalEffectId,
          spaceId: actor.spaceId,
          runId: card.runId,
          status: "denied",
          run: { userId: actor.userId },
        },
        select: { id: true, run: { select: { botId: true } } },
      });
      if (!effect) throw new NothingSkippedError();
      const botId = effect.run.botId;
      const inChat = members
        ? members.some((member) => member.botId === botId)
        : target.kind === "bot" && target.botId === botId;
      if (!inChat) throw new NothingSkippedError();
      const started = await tx.run.findUnique({
        where: { redoOfEffectId: effect.id },
        select: { id: true, status: true },
      });
      if (started) return { run: started, seq: null };
      if (asked.redone) throw new NothingSkippedError();
      if (target.kind === "bot") await assertTeachingSendAllowed(tx, actor, botId);
      const active = await tx.run.findMany({
        where: {
          threadId: target.threadId,
          botId,
          status: { in: [...QUEUE_HOLDING_RUN_STATUSES] },
        },
        select: { trigger: true, routine: { select: { inChat: true } } },
      });
      if (active.some(runHoldsChat)) {
        throw new ClientError("CONFLICT", "The bot is still working. Try again when it finishes.");
      }
      const blocks: MessageBlock[] = [{ kind: "text", text: input.text }];
      const message = await createThreadMessageInTransaction(tx, {
        threadId: target.threadId,
        role: "user",
        authorUserId: actor.userId,
        blocks,
      });
      const task = await tx.task.create({
        data: {
          spaceId: actor.spaceId,
          botId,
          threadId: target.threadId,
          userId: actor.userId,
          prompt: input.text,
          status: "queued",
        },
      });
      const run = await tx.run.create({
        data: {
          spaceId: actor.spaceId,
          botId,
          threadId: target.threadId,
          taskId: task.id,
          userId: actor.userId,
          status: "queued",
          trigger: "user",
          sourceMessageId: message.id,
          redoOfEffectId: effect.id,
        },
        select: { id: true, status: true },
      });
      await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
      const marked = changeMessageBlocks(card, (block) =>
        block.kind === "ask" && block.approvalEffectId === effect.id
          ? { ...block, redone: true as const }
          : block,
      );
      if (!marked) throw new NothingSkippedError();
      await tx.message.update({ where: { id: card.id }, data: { blocks: marked.stored } });
      await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId,
        type: "thread.message.updated",
        payload: { messageId: card.id, role: "bot", blocks: marked.blocks },
      });
      if (target.kind === "group") await touchGroupUpdatedAt(tx, target.groupId);
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        botId,
        runId: run.id,
        type: "thread.message.created",
        payload: {
          messageId: message.id,
          seq: message.seq,
          role: "user",
          blocks,
          author: await loadMessageAuthor(tx, actor.userId),
          runIds: [run.id],
        },
      });
      return { run, seq: event.seq };
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  // A repeat wakes the turn again, in case the first wake was lost.
  await Promise.all([
    enqueueRunsNeedingContinue(deps.jobs, [committed.run]),
    ...(committed.seq === null
      ? []
      : [
          deps.events.notify(target.threadId, committed.seq),
          deps.events.publishSpaceChange?.(actor.spaceId, "runs"),
        ]),
  ]);
  return { runId: committed.run.id };
}
