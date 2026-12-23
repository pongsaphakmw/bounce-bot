import type { JobPublisher, MessagingApprovalPress, MessagingSurface } from "@rakazo/adapter-kit";
import {
  CHAT_APP_PRESS_ALLOWED,
  CHAT_APP_PRESS_DENIED,
  CHAT_APP_PRESS_FAILED,
  CHAT_APP_PRESS_REFUSED,
  chatAppAllowAnswer,
  chatAppLateAnswer,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem, runAsTenant, storedMessageBlocks } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { wakeRun } from "../../runs/wakeups/wake-run.js";
import { mayAnswerFromChatApp, waitingApproval } from "./chat-approval-access.js";
import type { ChatApprovals } from "./chat-approvals.js";
import { approvalReferenceHash } from "./chat-approvals.js";

/** How long the chat app may take to show the person what became of their press. */
const PRESS_ANSWER_TIMEOUT_MS = 5_000;

type PressDeps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "answerRunInput">;
  jobs: Pick<JobPublisher, "enqueue">;
  messaging: MessagingSurface;
  approvals: Pick<ChatApprovals, "offered" | "settleNow">;
};

/** `runId` is set once the press is known to come from the person the approval was shown to. */
type PressOutcome = { text: string; runId?: string; answered?: true };

/**
 * Answers an approval from a verified press on one of its buttons in a chat app, as a tap on its
 * card would, and tells the presser what came of it. Never throws: a press that failed can be
 * pressed again, which a chat app's own retry of its webhook would only hide.
 */
export async function answerApprovalPress(
  deps: PressDeps,
  press: MessagingApprovalPress,
): Promise<void> {
  const outcome = await runAsSystem("answer an approval from a chat app", () =>
    decide(deps, press),
  ).catch((error): PressOutcome => {
    getLogger().error("chat app approval press failed", error);
    return { text: CHAT_APP_PRESS_FAILED };
  });
  const { text, runId } = outcome;
  if (runId && outcome.answered) await wakeRun(deps.jobs, runId);
  const { provider, pressId } = press;
  const operationId = `messaging.approval_press:${pressId}`;
  const signal = AbortSignal.timeout(PRESS_ANSWER_TIMEOUT_MS);
  const context = { operationId, traceId: operationId, spaceId: "", userId: "", signal };
  const told = deps.messaging.answerPress?.({ provider, pressId, text }, context);
  await bestEffort("answer a chat app approval press", told ?? Promise.resolve());
  if (runId) await bestEffort("settle a pressed approval", deps.approvals.settleNow(runId));
}

async function decide(deps: PressDeps, press: MessagingApprovalPress): Promise<PressOutcome> {
  const { prisma } = deps;
  const hash = approvalReferenceHash(press.reference);
  const offer = await prisma.chatApprovalOffer.findFirst({
    where: { OR: [{ allowHash: hash }, { denyHash: hash }] },
    include: { identity: true, outbound: { select: { providerHandle: true } } },
  });
  // Anyone but that account, or that button anywhere but in that message, learns nothing here.
  if (
    !offer ||
    offer.identity.provider !== press.provider ||
    offer.identity.address !== press.from ||
    offer.chatThreadId !== press.threadId
  )
    return { text: CHAT_APP_PRESS_REFUSED };
  const { runId, messageId, effectId, spaceId, userId, identity } = offer;
  // Pressed before its send was recorded.
  if (offer.outbound.providerHandle === null) return { text: CHAT_APP_PRESS_FAILED };
  if (offer.outbound.providerHandle !== press.handle) return { text: CHAT_APP_PRESS_REFUSED };

  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: { id: true, threadId: true, blocks: true },
  });
  const ask = message && waitingApproval(message, effectId);
  const allow = offer.allowHash === hash;
  if (message && ask && (await deps.approvals.offered(press.provider))) {
    const { threadId } = message;
    const answered = await runAsTenant({ spaceId, userId }, () =>
      deps.events.answerRunInput({
        spaceId,
        threadId,
        runId,
        messageId,
        approvalEffectId: effectId,
        answeredByUserId: userId,
        answer: allow ? chatAppAllowAnswer(ask) : "deny",
        answeredIn: press.provider,
        claim: async (tx) => {
          const link = { id: identity.id, botId: identity.botId, spaceId, userId };
          if (!(await mayAnswerFromChatApp(tx, link, threadId))) return false;
          const claimed = await tx.chatApprovalOffer.updateMany({
            where: { id: offer.id, usedAt: null },
            data: { usedAt: new Date() },
          });
          return claimed.count === 1;
        },
      }),
    );
    if (answered)
      return {
        text: allow ? CHAT_APP_PRESS_ALLOWED : CHAT_APP_PRESS_DENIED,
        runId,
        answered: true,
      };
  }

  // Not answered by this press: say how the request ended, or that it waits for them in the app.
  const [run, now] = await Promise.all([
    prisma.run.findUnique({ where: { id: runId }, select: { status: true } }),
    prisma.message.findUnique({ where: { id: messageId }, select: { id: true, blocks: true } }),
  ]);
  if (run?.status === "waiting_input" && now && waitingApproval(now, effectId))
    return { text: CHAT_APP_PRESS_REFUSED, runId };
  const ended = now
    ? storedMessageBlocks(now).find(
        (block) => block.kind === "ask" && block.approvalEffectId === effectId,
      )
    : undefined;
  return { text: chatAppLateAnswer(ended), runId };
}
