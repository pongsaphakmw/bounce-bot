import type { AgentSteeringMessage } from "@rakazo/adapter-kit";
import {
  containsMeetingTranscript,
  isLiveCallClientNonce,
  parseGoalCommand,
  redactSecrets,
} from "@rakazo/core";
import type { OpenRequestPart, Prisma } from "@rakazo/db";
import {
  carryRunRequests,
  loadRunRequests,
  RunHistoryWriteError,
  readMessageBlocks,
  saveRunRequest,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { RunContext } from "../assembly/run-context.js";
import { mayContainSkillBody } from "../lifecycle/routine-skills.js";
import { mayAskSeveral, ownParagraphs, splitRequest } from "./request-parts.js";
import { withCheckModel } from "./run-check.js";

// The system's own list of what a person asked a run for, so nothing asked is lost in a long run.
// It is made beside the turn and stored with the run; the model neither writes nor reads it.

/** Words of these are another sender's, or carry text from outside the chat. */
const OUTSIDE_BLOCKS = new Set(["channel_message", "bot_message_received", "delivery"]);

/**
 * Starts the list with what the run was started for: its message or its routine's instruction,
 * and any answer typed to its questions. Work already listed by an earlier attempt is kept.
 */
export function listFirstRequest(ctx: RunContext, routineInstructions: string | undefined): void {
  const { run, runId } = ctx;
  beside(ctx, async () => {
    await carryRunRequests(ctx.deps.prisma, run, leaseOf(ctx));
    // A skill's text came with its name; the person did not write it.
    if (routineInstructions && !mayContainSkillBody(routineInstructions))
      await listRequest(ctx, null, [routineInstructions]);
    await listMessages(ctx, {
      OR: [
        ...(run.sourceMessageId ? [{ id: run.sourceMessageId }] : []),
        // A message on its way to this run is listed once the run has read it.
        { runId, steeringMessages: { none: { claimedAt: null } } },
      ],
    });
  });
}

/** Lists what the messages that just joined the run add, withdraw or change. */
export function listJoinedRequests(
  ctx: RunContext,
  messages: readonly Pick<AgentSteeringMessage, "messageId" | "origin">[],
): void {
  const ids = messages.flatMap(({ messageId, origin }) => (origin === "user" ? [messageId] : []));
  if (ids.length) beside(ctx, () => listMessages(ctx, { id: { in: ids } }));
}

/**
 * What the run's person asked for and has not withdrawn, in the order asked. Waits for a list
 * still being made, at most as long as the check models may take. Empty when nothing was listed,
 * which is not a sign that all is done.
 */
export async function openRequestParts(ctx: RunContext): Promise<OpenRequestPart[]> {
  if (!tracksRequests(ctx)) return [];
  await ctx.state.requestList;
  return (await loadRunRequests(ctx.deps.prisma, ctx.runId)).open;
}

export function tracksRequests({ deps, run }: RunContext): boolean {
  return deps.experiments?.variant("request-tracking", run.userId) === "tracked";
}

/** One message after another, so each is read against the list the ones before it left. */
function beside(ctx: RunContext, work: () => Promise<void>): void {
  if (!tracksRequests(ctx)) return;
  ctx.state.requestList = (ctx.state.requestList ?? Promise.resolve())
    .then(work)
    .catch((error: unknown) => {
      // The run was stopped or taken over meanwhile; its next attempt makes the list.
      if (error instanceof RunHistoryWriteError) return;
      // Only the error's name: messages can carry what the person wrote.
      getLogger().warn("request_list.failed", {
        "error.name": error instanceof Error ? error.name : typeof error,
      });
    });
}

const leaseOf = (ctx: RunContext) => ({ owner: ctx.workerId, fence: ctx.fence });

/** Only the run's own person may add to the list: their messages, in the chat the run is in. */
async function listMessages(ctx: RunContext, where: Prisma.MessageWhereInput): Promise<void> {
  const messages = await ctx.deps.prisma.message.findMany({
    where: { ...where, threadId: ctx.run.threadId, role: "user", authorUserId: ctx.run.userId },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true, clientNonce: true },
  });
  for (const message of messages)
    await listRequest(ctx, message.id, await textsAsking(ctx, message));
}

/** The texts of a message in which its author asks for something. */
async function textsAsking(
  ctx: RunContext,
  message: { id: string; blocks: unknown; clientNonce: string | null },
): Promise<string[]> {
  // A live call's text is the voice model's wording.
  if (isLiveCallClientNonce(message.clientNonce)) return [];
  const { blocks, intact } = readMessageBlocks(message);
  if (!intact || blocks.some((block) => OUTSIDE_BLOCKS.has(block.kind))) return [];
  const texts = blocks.flatMap((block) =>
    block.kind === "text" && !containsMeetingTranscript(block.text) ? [block.text] : [],
  );
  const command = parseGoalCommand(texts[0] ?? "");
  if (!command) return texts;
  if (command.kind !== "set") return [];
  // A command that was refused set no goal, so it asks for nothing.
  const goal = await ctx.deps.prisma.goal.findFirst({
    where: { threadId: ctx.run.threadId, sourceMessageId: message.id },
    select: { id: true },
  });
  return goal ? [command.condition] : [];
}

async function listRequest(
  ctx: RunContext,
  messageId: string | null,
  texts: string[],
): Promise<void> {
  const { prisma } = ctx.deps;
  const { messageIds, open } = await loadRunRequests(prisma, ctx.runId);
  if (messageIds.has(messageId)) return;
  const paragraphs = texts.flatMap(ownParagraphs);
  // Even a short message can withdraw something, so with a list each one is read.
  if (!paragraphs.length || (!open.length && !mayAskSeveral(paragraphs))) return;
  const split = await withCheckModel(ctx, (model) => {
    const redacted = (text: string) => redactSecrets(text, ctx.secrets);
    return splitRequest(
      model,
      texts.map(redacted).flatMap(ownParagraphs),
      open.map(({ words }) => redacted(words)),
    );
  });
  if (!split) return;
  await saveRunRequest(prisma, ctx.run, leaseOf(ctx), {
    messageId,
    paragraphs: split.paragraphs,
    parts: split.parts,
    withdrawn: split.withdrawn.flatMap((index) => open[index] ?? []),
  });
}
