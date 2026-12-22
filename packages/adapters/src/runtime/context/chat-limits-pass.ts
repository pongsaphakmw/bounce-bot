import type { AgentRunRequest, AgentRuntime, JobPublisher } from "@rakazo/adapter-kit";
import { historyLimitsJob, historyLimitsJobKey } from "@rakazo/adapter-kit";
import { deadlineSignal, sliceWellFormed } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  LeaseHeldError,
  readHistoryLimitState,
  recordUsage,
  runAsTenant,
  storedHistoryLimits,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Experiments } from "../../analytics/experiments.js";
import {
  limitAuthors,
  nextHistoryLimits,
  ownPassages,
  parseLimitsAnswer,
} from "./history-limits.js";
import {
  HISTORY_LIMITS_INSTRUCTIONS,
  historyLimitsList,
  limitMessageLine,
} from "./history-limits.prompt.js";
import { loadSpacePeople } from "./history-speakers.js";

type ChatLimitsDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  runtime: AgentRuntime;
  experiments?: Pick<Experiments, "variant">;
  resolveModel: (scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  }) => Promise<AgentRunRequest["model"]>;
};

/** The recent exchanges a request always holds: a chat this short has nothing to lose yet. */
const UNREAD_BEFORE_READING = 8;
/** An existing chat reads this much of its past, once. */
const MAX_MESSAGES_READ = 200;
const MAX_PROMPT_CHARS = 60_000;
const MODEL_TIMEOUT_MS = 2 * 60_000;
const BACKUP_DELAY_MS = 5 * 60_000;
const LEASE_TTL_MS = 60_000;

/** Whether this chat keeps limits; the chat owner's variant, so every run in it agrees. */
export function chatLimitsOn(
  experiments: Pick<Experiments, "variant"> | undefined,
  userId: string,
): boolean {
  return experiments?.variant("chat-limits", userId) === "on";
}

/** The chat, when people's messages in it wait to be read for limits. */
async function dueChat(
  deps: ChatLimitsDeps,
  db: Prisma.TransactionClient | PrismaClient,
  threadId: string,
) {
  const thread = await db.thread.findUnique({ where: { id: threadId } });
  // A group has several bots, so whom a limit was meant for is not known.
  if (!thread || thread.groupId || thread.helperBotId) return null;
  if (!chatLimitsOn(deps.experiments, thread.userId)) return null;
  const state = readHistoryLimitState(thread.historyLimits, thread.historyCompactionGeneration);
  const after = Math.max(state.readThroughSeq, state.failedThroughSeq ?? -1);
  if (thread.nextMessageSeq - 1 - after < UNREAD_BEFORE_READING) return null;
  // Every message in the user's role takes a place among the recent exchanges.
  const exchanges = await db.message.count({
    where: { threadId, role: "user", seq: { gt: after } },
  });
  if (exchanges < UNREAD_BEFORE_READING) return null;
  const own = await db.message.findFirst({
    where: {
      threadId,
      role: "user",
      authorUserId: { not: null },
      seq: { gt: state.readThroughSeq },
    },
    select: { id: true },
  });
  if (!own) return null;
  const anchor = thread.sideChatOfMessageId
    ? await db.message.findUnique({
        where: { id: thread.sideChatOfMessageId },
        select: { thread: { select: { botId: true, memberBotId: true } } },
      })
    : null;
  const botId =
    thread.botId ?? thread.memberBotId ?? anchor?.thread.botId ?? anchor?.thread.memberBotId;
  return botId ? { thread, botId, state } : null;
}

/**
 * Reads people's new messages in a chat for limits, before they leave the recent exchanges. Safe
 * to repeat: one process reads at a time, and a chat with too little new costs no model call.
 * Throws `LeaseHeldError` while another process reads.
 */
export async function readChatLimits(
  deps: ChatLimitsDeps,
  threadId: string,
  requesterId: string,
): Promise<void> {
  if (!(await dueChat(deps, deps.prisma, threadId))) return;
  await withLease(
    deps.prisma,
    `history.limits:${threadId}`,
    { ttlMs: LEASE_TTL_MS },
    async ({ signal }) => {
      // Runs that ended while this worked are read by the same holder.
      for (;;) {
        const due = await dueChat(deps, deps.prisma, threadId);
        if (!due || !(await readNewMessages(deps, due, requesterId, signal))) return;
      }
    },
  );
}

/** Reads once; false when it stopped without moving on. */
async function readNewMessages(
  deps: ChatLimitsDeps,
  { thread, botId, state }: NonNullable<Awaited<ReturnType<typeof dueChat>>>,
  requesterId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { spaceId, id: threadId, historyCompactionGeneration: generation } = thread;
  // The member whose turn asked for it pays, as for the turn. One who has left pays nothing.
  if (
    requesterId !== thread.userId &&
    !(await deps.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId: requesterId } },
      select: { id: true },
    }))
  ) {
    return false;
  }
  const messages = (
    await deps.prisma.message.findMany({
      where: { threadId, seq: { gt: state.readThroughSeq } },
      orderBy: { seq: "desc" },
      take: MAX_MESSAGES_READ,
      select: {
        id: true,
        seq: true,
        role: true,
        authorUserId: true,
        clientNonce: true,
        blocks: true,
      },
    })
  ).reverse();
  const through = messages.at(-1)?.seq;
  if (through === undefined) return false;
  const authors = await limitAuthors(deps.prisma, thread, botId, messages);
  const own = messages.filter((message) => authors.has(message.authorUserId ?? ""));
  const memberCount = await deps.prisma.spaceMember.count({ where: { spaceId } });
  const people = await loadSpacePeople(deps.prisma, memberCount, thread.userId, own);
  const chunks: Array<{ through: number; lines: string[] }> = [];
  let size = 0;
  for (const message of own) {
    const passages = ownPassages(message).join("\n\n");
    if (!passages) continue;
    const line = limitMessageLine(
      message.seq,
      people?.get(message.authorUserId as string),
      sliceWellFormed(passages, MAX_PROMPT_CHARS),
    );
    if (!chunks.length || size + line.length > MAX_PROMPT_CHARS) {
      chunks.push({ through: message.seq, lines: [] });
      size = 0;
    }
    const chunk = chunks.at(-1)!;
    chunk.lines.push(line);
    chunk.through = message.seq;
    size += line.length;
  }

  let limits = state.limits;
  let readThroughSeq = state.readThroughSeq;
  // A clear while the pass runs moves the generation, and nothing is written.
  const save = async (failedThroughSeq?: number) => {
    signal.throwIfAborted();
    const saved = await deps.prisma.thread.updateMany({
      where: { id: threadId, historyCompactionGeneration: generation },
      data: {
        historyLimits: storedHistoryLimits(generation, {
          limits,
          readThroughSeq,
          ...(failedThroughSeq === undefined ? {} : { failedThroughSeq }),
        }),
      },
    });
    return saved.count === 1;
  };
  for (const [index, chunk] of chunks.entries()) {
    let proposed: ReturnType<typeof parseLimitsAnswer>;
    try {
      const answer = await askForLimits(deps, {
        spaceId,
        userId: requesterId,
        botId,
        threadId,
        operationId: `limits:${threadId}:${chunk.through}`,
        prompt: [historyLimitsList(limits.filter((limit) => !limit.lifted)), ...chunk.lines]
          .filter(Boolean)
          .join("\n"),
        signal,
      });
      // Nothing to read limits with.
      if (answer === null) return false;
      proposed = parseLimitsAnswer(answer);
    } catch (error) {
      signal.throwIfAborted();
      getLogger().error("history.limits model call failed", error);
      proposed = null;
    }
    if (!proposed) {
      getLogger().warn("history.limits unreadable; kept the earlier ones", {
        "thread.id": threadId,
      });
      await save(through);
      return false;
    }
    limits =
      nextHistoryLimits({
        threadId,
        previous: limits,
        proposed,
        messages: own,
        authors,
        people,
      }) ?? limits;
    readThroughSeq = index === chunks.length - 1 ? through : chunk.through;
    if (!(await save())) return false;
  }
  if (chunks.length) return true;
  readThroughSeq = through;
  return save();
}

/** The model's answer, or null when no model is configured to ask. */
async function askForLimits(
  deps: ChatLimitsDeps,
  call: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    operationId: string;
    prompt: string;
    signal: AbortSignal;
  },
): Promise<string | null> {
  const { spaceId, userId, botId, threadId, operationId } = call;
  // Their credentials are only readable as them.
  const model = await runAsTenant({ spaceId, userId }, () =>
    deps.resolveModel({ userId, spaceId, botId }),
  );
  if (!deps.runtime.describe().capabilities.compaction || model.provider === "scripted")
    return null;
  const usage = { spaceId, userId, botId, operationId, operationKind: "compaction" as const };
  let answer = "";
  for await (const event of deps.runtime.run(
    {
      botId,
      threadId,
      runId: operationId,
      usageOperationKind: "compaction",
      onUsage: async (event) => {
        await recordUsage(deps.prisma, event, usage);
      },
      prompt: call.prompt,
      instructions: HISTORY_LIMITS_INSTRUCTIONS,
      history: [],
      tools: [],
      model,
      allowSilentEmpty: true,
    },
    {
      operationId,
      traceId: operationId,
      spaceId,
      userId,
      signal: deadlineSignal(MODEL_TIMEOUT_MS, call.signal),
    },
  )) {
    if (event.type === "usage" && !event.accounted) {
      await recordUsage(deps.prisma, event, usage);
    }
    if (event.type === "done" && event.text) answer = event.text;
  }
  return answer;
}

/** The pass in the process that ended the run; its backup job goes once it is done. */
async function readAfterRun(deps: ChatLimitsDeps, threadId: string, userId: string) {
  try {
    await readChatLimits(deps, threadId, userId);
  } catch (error) {
    // The holder reads what is new; the backup job stays in case it dies first.
    if (error instanceof LeaseHeldError) return;
    await deps.jobs.enqueue(historyLimitsJob(threadId, userId));
    throw error;
  }
  await deps.jobs.cancel(historyLimitsJobKey(threadId));
}

/**
 * Finalizes a run and, when its chat has unread messages, reads them for limits. The read starts
 * here, in the process that ended the run; its backup job is written in the transaction that
 * ends the run, so a process that dies in between still gets the chat read.
 */
export function chatLimitsFinalize(
  deps: ChatLimitsDeps,
  finalizeRun: ThreadEvents["finalizeRun"],
): ThreadEvents["finalizeRun"] {
  return async (input) => {
    let payer: string | undefined;
    const result = await finalizeRun({
      ...input,
      onFinalized: async (tx, state) => {
        payer = undefined;
        const goalId = (await input.onFinalized?.(tx, state)) ?? null;
        if (!(await dueChat(deps, tx, input.threadId))) return goalId;
        const run = await tx.run.findUnique({
          where: { id: input.runId },
          select: { userId: true },
        });
        if (!run) return goalId;
        payer = run.userId;
        await deps.jobs.enqueueIn(
          tx,
          historyLimitsJob(input.threadId, payer, new Date(Date.now() + BACKUP_DELAY_MS)),
        );
        return goalId;
      },
    });
    if (result && payer) {
      void bestEffort("history.limits", readAfterRun(deps, input.threadId, payer));
    }
    return result;
  };
}
