import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

/** The step a turn was asked to do again, after nobody answered its approval card in time. */
type SkippedStep = {
  /** The tool that asked. The turn asks a person before it runs again. */
  kind: string;
  /** What the card showed: the bot's own arguments, which may hold outside text. */
  card: string;
};

const MAX_SKIPPED_CARD_CHARS = 4_000;

/**
 * The skipped step a run picks up, or undefined for any other run. A retry keeps the source
 * message and a delegated run names its parent, so both carry the step on.
 */
export async function loadSkippedStep(
  prisma: PrismaClient,
  run: {
    spaceId: string;
    userId: string;
    sourceMessageId: string | null;
    delegatedFromRunId: string | null;
  },
): Promise<SkippedStep | undefined> {
  const from = [
    ...(run.sourceMessageId ? [{ sourceMessageId: run.sourceMessageId }] : []),
    ...(run.delegatedFromRunId ? [{ id: run.delegatedFromRunId }] : []),
  ];
  if (!from.length) return undefined;
  const redo = await prisma.run.findFirst({
    where: {
      spaceId: run.spaceId,
      userId: run.userId,
      redoOfEffectId: { not: null },
      OR: from,
    },
    select: { redoOfEffectId: true },
  });
  if (!redo?.redoOfEffectId) return undefined;
  const effect = await prisma.externalEffect.findFirst({
    where: { id: redo.redoOfEffectId, spaceId: run.spaceId, run: { userId: run.userId } },
    select: { id: true, kind: true, runId: true },
  });
  if (!effect) return undefined;
  const messages = await prisma.message.findMany({
    where: { runId: effect.runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  const card = messages
    .flatMap(storedMessageBlocks)
    .find((block) => block.kind === "ask" && block.approvalEffectId === effect.id);
  return {
    kind: effect.kind,
    // The card was redacted and capped when it was posted; the saved arguments were not.
    card:
      card?.kind === "ask"
        ? JSON.stringify({
            asked: card.text,
            detail: card.detail,
            draft: card.outgoingDraft?.values,
          }).slice(0, MAX_SKIPPED_CARD_CHARS)
        : "",
  };
}
