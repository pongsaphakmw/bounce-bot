import { ORPCError } from "@orpc/server";
import { wakeRun } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  blockNextSteps,
  MODEL_REQUIRED_SEND_ERROR,
  NEXT_STEP_CLIENT_NONCE_PREFIX,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { appendEventInTransaction, changeMessageBlocks, IsolationError } from "@rakazo/db";
import { assertTeachingSendAllowed } from "../bots/taught-skills.js";
import type { RouterDeps } from "../router.js";
import { botsRunOwnModels, modelSetup } from "../routes/shared.js";
import { assertShownThread } from "./chat-moved.js";
import { resolveThreadTarget } from "./thread-target.js";

interface StepOnCard {
  messageId: string;
  index: number;
  text: string;
}

/**
 * Sends one of a card's next steps as the person's own message. The text is the whole of it: the
 * run it starts gets no arguments, and a bot at work never takes it into the turn it is in. Two
 * presses share one message, so a step starts once.
 */
export async function startNextStep(
  deps: RouterDeps,
  actor: Actor,
  input: StepOnCard & {
    botId?: string;
    groupId?: string;
    sideThreadId?: string;
    expectedThreadId?: string;
  },
): Promise<void> {
  const target = await resolveThreadTarget(deps.prisma, actor, input);
  assertShownThread(target, input.expectedThreadId);
  if (target.kind !== "bot") throw new IsolationError();
  const { botId, threadId } = target;
  if ((await modelSetup(deps, actor)).needsModel && !(await botsRunOwnModels(deps, actor, [botId])))
    throw new ORPCError("BAD_REQUEST", { message: MODEL_REQUIRED_SEND_ERROR });
  await assertTeachingSendAllowed(deps.prisma, actor, botId);
  const sent = await deps.events.sendUserMessage({
    spaceId: actor.spaceId,
    threadId,
    botId,
    userId: actor.userId,
    authorUserId: actor.userId,
    blocks: [{ kind: "text", text: input.text }],
    prompt: input.text,
    trigger: "user",
    ownRun: true,
    linkMessageToRun: true,
    clientNonce: `${NEXT_STEP_CLIENT_NONCE_PREFIX}${input.messageId}:${input.index}`,
    claim: (tx) => markStarted(tx, { spaceId: actor.spaceId, botId, threadId }, input),
  });
  if (sent.taskId && sent.runId) await wakeRun(deps.jobs, sent.runId);
}

/** Shows the step as started, with the text it was started with. False when it already was. */
async function markStarted(
  tx: Prisma.TransactionClient,
  chat: { spaceId: string; botId: string; threadId: string },
  { messageId, index, text }: StepOnCard,
): Promise<boolean> {
  const card = await tx.message.findFirst({
    where: { id: messageId, threadId: chat.threadId, botId: chat.botId, role: "bot" },
    select: { id: true, blocks: true },
  });
  let started = false;
  const marked =
    card &&
    changeMessageBlocks(card, (block) => {
      const steps = blockNextSteps(block);
      const step = steps?.[index];
      if (!steps || !step) return block;
      started = Boolean(step.started);
      if (started) return block;
      return { ...block, nextSteps: steps.with(index, { text, started: true as const }) };
    });
  if (started) return false;
  if (!marked) throw new IsolationError();
  await tx.message.update({ where: { id: messageId }, data: { blocks: marked.stored } });
  await appendEventInTransaction(tx, {
    ...chat,
    type: "thread.message.updated",
    payload: { messageId, role: "bot", blocks: marked.blocks },
  });
  return true;
}
