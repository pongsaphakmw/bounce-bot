import { createHash, randomBytes } from "node:crypto";
import type {
  AdapterContext,
  JobPublisher,
  MessagingSendResult,
  MessagingSurface,
} from "@rakazo/adapter-kit";
import { messagingApprovalSettleJob, RetryJobLaterError } from "@rakazo/adapter-kit";
import {
  CHAT_APP_ALLOW_LABEL,
  CHAT_APP_APPROVAL_HEADING,
  CHAT_APP_DENY_LABEL,
  chatAppApprovalEnding,
  chatAppApprovalNote,
  chatAppApprovalRequest,
} from "@rakazo/core";
import type { MessagingIdentity, PrismaClient } from "@rakazo/db";
import { runAsSystem, storedMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { MessagingSendError } from "../chat-sdk-surface.js";
import { mayAnswerFromChatApp, waitingApproval } from "./chat-approval-access.js";

/** How long one edit of a sent approval may take. */
const SETTLE_TIMEOUT_MS = 15_000;
/** An answered approval's buttons are tried again this long; after that only a press meets them. */
const SETTLE_RETRY_MS = 24 * 60 * 60_000;
/** A settled offer is kept this long, so a late press still hears how its request ended. */
const OFFER_KEPT_MS = 7 * 24 * 60 * 60_000;
const SWEEP_BATCH = 100;

/** The stored form of a button's reference, which cannot be turned back into one. */
export function approvalReferenceHash(reference: string): string {
  return createHash("sha256").update(reference).digest("hex");
}

/** Approvals shown with buttons in a linked 1:1 chat: sent, then rewritten once they end. */
export class ChatApprovals {
  constructor(
    private readonly deps: {
      prisma: PrismaClient;
      messaging: MessagingSurface;
      jobs: Pick<JobPublisher, "enqueue">;
      webOrigin?: string | undefined;
    },
  ) {}

  /** Whether this chat app shows approvals with buttons, and the deployment lets it. */
  async offered(provider: string): Promise<boolean> {
    const { messaging } = this.deps;
    const platform = messaging.describePlatform
      ? await messaging.describePlatform(provider)
      : messaging.platforms().find((entry) => entry.provider === provider);
    return platform?.capabilities.approvalButtons === true;
  }

  /**
   * Sends a recorded message as an approval with buttons, or returns null, with nothing sent, when
   * it is not one this person may answer here, or the chat app cannot show all of it.
   */
  async send(
    row: { id: string; idempotencyKey: string; sourceMessageId: string | null },
    identity: MessagingIdentity,
    chatThreadId: string,
    context: AdapterContext,
  ): Promise<(MessagingSendResult & { runId: string }) | null> {
    const { prisma, messaging } = this.deps;
    const messageId = row.sourceMessageId;
    if (!identity.answersApprovals || !messageId || row.idempotencyKey !== `msg:${messageId}`)
      return null;
    if (!messaging.postApproval || !(await this.offered(identity.provider))) return null;
    const message = await prisma.message.findUnique({
      where: { id: messageId },
      select: { id: true, threadId: true, runId: true, blocks: true },
    });
    const ask = message && waitingApproval(message);
    const request = ask && chatAppApprovalRequest(ask);
    if (!message?.runId || !ask?.approvalEffectId || !request) return null;
    const { id: identityId, userId, spaceId, botId } = identity;
    const run = await prisma.run.findFirst({
      where: {
        id: message.runId,
        userId,
        spaceId,
        botId,
        status: "waiting_input",
        effects: { some: { id: ask.approvalEffectId, status: "intended" } },
      },
      select: { id: true },
    });
    const allowed =
      run &&
      (await prisma.$transaction((tx) => mayAnswerFromChatApp(tx, identity, message.threadId)));
    if (!allowed) return null;

    // New references for every try: only the message this send returns is the one they answer.
    const allow = randomBytes(32).toString("base64url");
    const deny = randomBytes(32).toString("base64url");
    const offer = {
      chatThreadId,
      runId: run.id,
      messageId,
      effectId: ask.approvalEffectId,
      allowHash: approvalReferenceHash(allow),
      denyHash: approvalReferenceHash(deny),
    };
    await prisma.chatApprovalOffer.upsert({
      where: { outboundId: row.id },
      create: { ...offer, outboundId: row.id, spaceId, userId, identityId },
      update: { ...offer, usedAt: null, settledAt: null },
    });
    const { webOrigin } = this.deps;
    const appUrl = webOrigin && new URL(`/app/${encodeURIComponent(botId)}`, webOrigin).href;
    const sent = await messaging.postApproval(
      {
        threadId: chatThreadId,
        heading: CHAT_APP_APPROVAL_HEADING,
        request,
        footer: chatAppApprovalNote(appUrl),
        buttons: [
          { label: CHAT_APP_ALLOW_LABEL, reference: allow, tone: "allow" },
          { label: CHAT_APP_DENY_LABEL, reference: deny, tone: "deny" },
        ],
      },
      context,
    );
    if (sent) return { ...sent, runId: run.id };
    await prisma.chatApprovalOffer.deleteMany({ where: { outboundId: row.id } });
    return null;
  }

  /** `settle` straight away; what fails is left to its job. */
  async settleNow(runId: string): Promise<void> {
    await this.settle(runId).catch(async (error) => {
      getLogger().warn("could not take the buttons off an ended approval", { error });
      await this.deps.jobs.enqueue(
        messagingApprovalSettleJob(runId, new Date(Date.now() + SETTLE_TIMEOUT_MS)),
      );
    });
  }

  /**
   * Rewrites the run's approvals that no longer wait: the message says how each ended, and its
   * buttons go. A press on one that could not be rewritten is refused all the same.
   */
  async settle(runId: string): Promise<void> {
    await runAsSystem("take the buttons off ended approvals", async () => {
      const offers = await this.deps.prisma.chatApprovalOffer.findMany({
        where: { runId, settledAt: null },
        include: {
          run: { select: { status: true } },
          outbound: { select: { status: true, providerHandle: true } },
        },
      });
      let failure: unknown;
      for (const offer of offers) {
        await this.settleOffer(offer).catch((error) => {
          failure ??= error;
        });
      }
      if (!failure) return;
      const wait = failure instanceof MessagingSendError ? failure.retryAfterMs : null;
      throw wait ? new RetryJobLaterError(wait, { cause: failure }) : failure;
    });
  }

  private async settleOffer(offer: {
    id: string;
    chatThreadId: string;
    messageId: string;
    effectId: string;
    run: { status: string };
    outbound: { status: string; providerHandle: string | null };
  }): Promise<void> {
    const { prisma, messaging } = this.deps;
    const message = await prisma.message.findUnique({
      where: { id: offer.messageId },
      select: { id: true, blocks: true },
    });
    if (offer.run.status === "waiting_input" && message && waitingApproval(message, offer.effectId))
      return;
    const { providerHandle: handle, status } = offer.outbound;
    // Still being sent: the sender settles it once it knows which message it became.
    if (handle === null && status !== "failed") return;
    if (handle) {
      const block = message
        ? storedMessageBlocks(message).find(
            (entry) => entry.kind === "ask" && entry.approvalEffectId === offer.effectId,
          )
        : undefined;
      const request = block && chatAppApprovalRequest(block);
      const operationId = `messaging.approval_settle:${offer.id}`;
      await messaging.settleApproval?.(
        {
          threadId: offer.chatThreadId,
          handle,
          heading: chatAppApprovalEnding(block),
          ...(request ? { request } : {}),
        },
        {
          operationId,
          traceId: operationId,
          spaceId: "",
          userId: "",
          signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS),
        },
      );
    }
    await prisma.chatApprovalOffer.updateMany({
      where: { id: offer.id },
      data: { settledAt: new Date() },
    });
  }

  /** Safety sweep: settles what lost its job, and forgets offers nobody will press any more. */
  async sweep(now: Date): Promise<void> {
    const { prisma, jobs } = this.deps;
    const ended = (updatedAt: { gt: Date } | { lt: Date }) => ({
      run: { status: { not: "waiting_input" }, updatedAt },
    });
    const stuck = await prisma.chatApprovalOffer.findMany({
      where: { settledAt: null, ...ended({ gt: new Date(now.getTime() - SETTLE_RETRY_MS) }) },
      distinct: ["runId"],
      take: SWEEP_BATCH,
      select: { runId: true },
    });
    for (const { runId } of stuck)
      await jobs.enqueue({ ...messagingApprovalSettleJob(runId, now), keepExisting: true });
    await prisma.chatApprovalOffer.deleteMany({
      where: ended({ lt: new Date(now.getTime() - OFFER_KEPT_MS) }),
    });
  }
}
