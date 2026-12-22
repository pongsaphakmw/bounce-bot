import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  PENDING_ASK_SCAN,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RunContext } from "../../assembly/run-context.js";
import type { WriteCheck } from "./write-check.js";

/**
 * Puts what reading the item back showed on the card that approved the write. One that needed no
 * approval has no card, and the check stays in the bot's result.
 */
export async function showWriteCheck(
  ctx: RunContext,
  effectId: string,
  check: Exclude<WriteCheck, "not_checked">,
): Promise<void> {
  const { prisma, events } = ctx.deps;
  const { threadId } = ctx.run;
  const seq = await bestEffort(
    "show a write's check on its card",
    prisma.$transaction(
      (tx) => markCard(tx, ctx, effectId, check),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    ),
  );
  if (seq !== undefined) await bestEffort("notify a write's check", events.notify(threadId, seq));
}

async function markCard(
  tx: Prisma.TransactionClient,
  { run, runId }: RunContext,
  effectId: string,
  check: Exclude<WriteCheck, "not_checked">,
): Promise<number | undefined> {
  const { threadId, spaceId, botId } = run;
  // Match clearThread: thread first, then messages.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
  const messages = await tx.message.findMany({
    where: { threadId, runId, role: "bot" },
    orderBy: { seq: "desc" },
    take: PENDING_ASK_SCAN,
    select: { id: true, blocks: true },
  });
  for (const message of messages) {
    const changed = changeMessageBlocks(message, (block) =>
      block.kind === "ask" && block.approvalEffectId === effectId ? { ...block, check } : block,
    );
    if (!changed) continue;
    await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
    const event = await appendEventInTransaction(tx, {
      spaceId,
      threadId,
      botId,
      type: "thread.message.updated",
      runId,
      payload: { messageId: message.id, role: "bot", blocks: changed.blocks },
    });
    return event.seq;
  }
  return undefined;
}
