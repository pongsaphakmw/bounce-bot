import type { MessageBlock } from "@rakazo/contracts";
import type { MessagingIdentity, Prisma } from "@rakazo/db";
import {
  accountDeactivated,
  organizationPolicyForSpace,
  pendingAskIn,
  spacePaused,
} from "@rakazo/db";
import { isLinkedChat } from "../../threads/linked-chat-thread.js";

type ApprovalLink = Pick<MessagingIdentity, "id" | "userId" | "spaceId" | "botId">;

/**
 * Whether a person may answer this chat's approvals from their linked account right now: they
 * turned it on and are still linked, signed in somewhere, active and in the Space, which neither
 * pauses nor restricts approvals, and the chat is still the one their messages reach.
 */
export async function mayAnswerFromChatApp(
  tx: Prisma.TransactionClient,
  { id, userId, spaceId, botId }: ApprovalLink,
  threadId: string,
): Promise<boolean> {
  const linked = await tx.messagingIdentity.findFirst({
    where: { id, userId, spaceId, botId, answersApprovals: true },
    select: { id: true },
  });
  if (!linked || (await accountDeactivated(tx, userId)) || (await spacePaused(tx, spaceId)))
    return false;
  const session = await tx.session.findFirst({
    where: { userId, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  const member = await tx.spaceMember.findFirst({
    where: { spaceId, userId },
    select: { id: true },
  });
  if (!session || !member) return false;
  const policy = await organizationPolicyForSpace(tx, spaceId);
  if (!policy.allowNeverAsk || !policy.allowPermanentApprovals) return false;
  return isLinkedChat(tx, { threadId, botId, userId, spaceId });
}

/** The approval a message still asks for, when it is all the message holds. */
export function waitingApproval(
  message: { id: string; blocks: unknown },
  effectId?: string,
): Extract<MessageBlock, { kind: "ask" }> | undefined {
  if (!Array.isArray(message.blocks) || message.blocks.length !== 1) return undefined;
  const ask = pendingAskIn(message)?.ask;
  if (!ask?.approvalEffectId || (effectId && ask.approvalEffectId !== effectId)) return undefined;
  return ask;
}
