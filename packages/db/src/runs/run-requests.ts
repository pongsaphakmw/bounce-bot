import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import { z } from "zod";
import type { Prisma, PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import {
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "../database/transaction-retry.js";
import { loadSpaceContentKeys } from "../encryption/content-encryption.js";
import type { RunLease } from "../threads/messages.js";
import { assertRunCanWriteHistory } from "../threads/messages.js";

/**
 * A part's words are copied from the message. They are kept with the paragraph they stand in,
 * because alone they can say the opposite: "email customer A" out of "Never email customer A".
 */
const RunRequestSchema = z.object({
  paragraphs: z.array(z.string()),
  parts: z.array(
    z.object({
      words: z.string(),
      paragraph: z.number().int().nonnegative(),
      /** "open" or "withdrawn"; a reader takes any other as no longer open. */
      status: z.string(),
    }),
  ),
});
type StoredRequest = z.infer<typeof RunRequestSchema>;

/** Which part of a run's list: the row that holds it and its place there. */
type RequestPartRef = { requestId: string; index: number };

export type OpenRequestPart = RequestPartRef & {
  words: string;
  /** Where the words stand. Read them inside it: a "never" may stand outside the words. */
  paragraph: string;
};

type ListedRun = { id: string; spaceId: string; threadId: string };

const listed = { id: true, messageId: true, request: true } as const;

/** What a run's messages ask for, in the order they were sent. */
export async function loadRunRequests(prisma: PrismaClient, runId: string) {
  const rows = await prisma.runRequest.findMany({
    where: { runId },
    select: { ...listed, message: { select: { seq: true } } },
  });
  // A routine's instruction is no message and comes before any.
  rows.sort((left, right) => (left.message?.seq ?? -1) - (right.message?.seq ?? -1));
  const open = rows.flatMap((row): OpenRequestPart[] => {
    const { paragraphs, parts } = readJsonColumn(RunRequestSchema, row.request, column(row.id), {
      fallback: { paragraphs: [], parts: [] },
    });
    return parts.flatMap(({ words, paragraph, status }, index) =>
      status === "open"
        ? [{ requestId: row.id, index, words, paragraph: paragraphs[paragraph] ?? words }]
        : [],
    );
  });
  return { messageIds: new Set(rows.map((row) => row.messageId)), open };
}

/**
 * Stores what one message of a run asks for and closes what it withdraws, together. A message
 * already stored is left as it is. Throws RunHistoryWriteError once the attempt may not write.
 */
export async function saveRunRequest(
  prisma: PrismaClient,
  run: ListedRun,
  lease: RunLease,
  input: {
    messageId: string | null;
    paragraphs: string[];
    parts: { words: string; paragraph: number }[];
    withdrawn: RequestPartRef[];
  },
): Promise<void> {
  const { messageId, paragraphs, withdrawn } = input;
  await writeRunRequests(prisma, run, lease, async (tx) => {
    if (
      await tx.runRequest.findFirst({ where: { runId: run.id, messageId }, select: { id: true } })
    )
      return;
    const touched = await tx.runRequest.findMany({
      where: { runId: run.id, id: { in: withdrawn.map(({ requestId }) => requestId) } },
      select: listed,
    });
    for (const row of touched) {
      const request = readJsonColumn(RunRequestSchema, row.request, column(row.id), "reject");
      for (const { requestId, index } of withdrawn) {
        const part = requestId === row.id ? request.parts[index] : undefined;
        if (part?.status === "open") part.status = "withdrawn";
      }
      await tx.runRequest.update({ where: { id: row.id }, data: { request } });
    }
    const request: StoredRequest = {
      paragraphs,
      parts: input.parts.map((part) => ({ ...part, status: "open" })),
    };
    await tx.runRequest.create({
      data: { spaceId: run.spaceId, threadId: run.threadId, runId: run.id, messageId, request },
    });
  });
}

/**
 * A run that answers a message an earlier run of the bot answered (a goal's next turn, a retry)
 * goes on with the list that run left, so nothing withdrawn there comes back.
 */
export async function carryRunRequests(
  prisma: PrismaClient,
  run: ListedRun & { botId: string; userId: string; sourceMessageId: string | null },
  lease: RunLease,
): Promise<void> {
  if (!run.sourceMessageId) return;
  if (await prisma.runRequest.findFirst({ where: { runId: run.id }, select: { id: true } })) return;
  const earlier = await prisma.runRequest.findFirst({
    where: {
      messageId: run.sourceMessageId,
      run: { id: { not: run.id }, botId: run.botId, userId: run.userId, threadId: run.threadId },
    },
    orderBy: { run: { createdAt: "desc" } },
    select: { runId: true },
  });
  if (!earlier) return;
  await writeRunRequests(prisma, run, lease, async (tx) => {
    const rows = await tx.runRequest.findMany({ where: { runId: earlier.runId }, select: listed });
    for (const { messageId, request } of rows)
      await tx.runRequest.create({
        data: {
          spaceId: run.spaceId,
          threadId: run.threadId,
          runId: run.id,
          messageId,
          request: request as Prisma.InputJsonValue,
        },
      });
  });
}

/**
 * A cleared chat starts over, so the goal set in it and what its runs were asked go with its
 * messages. The caller holds the thread's row, so no run adds to the list until the clear commits.
 */
export async function clearChatRequests(tx: Prisma.TransactionClient, threadId: string) {
  await tx.goal.deleteMany({ where: { threadId } });
  await tx.runRequest.deleteMany({ where: { threadId } });
}

async function writeRunRequests(
  prisma: PrismaClient,
  run: ListedRun,
  lease: RunLease,
  write: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<void> {
  await loadSpaceContentKeys(prisma, run.spaceId);
  await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      // The chat before the run, as every writer locks them, so a clear is before or after this.
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR SHARE`;
      const row = await assertRunCanWriteHistory(tx, run.id, { lease });
      // A list finished after its run is of no use, and its chat may have been cleared since.
      if (ACTIVE_RUN_STATUSES.some((status) => status === row?.status)) await write(tx);
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

const column = (id: string) => ({ table: "run_requests", column: "request", id });
