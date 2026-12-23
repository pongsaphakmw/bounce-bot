import type { Actor } from "@rakazo/contracts";
import { OWNER_RULES_MAX } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";

type Person = Pick<Actor, "spaceId" | "userId">;

const RULE_SELECT = { id: true, rule: true, fromPrivateChat: true } as const;

/** A person's rule as their run reads it. */
export type RunOwnerRule = { id: string; rule: string; fromPrivateChat: boolean };

/**
 * Saves a rule, or finds the same one already saved, or refuses once the person has as many as a
 * bot may carry. Saves for one person and bot take turns, so two at once cannot pass the limit.
 */
export async function saveOwnerRule(
  prisma: Pick<PrismaClient, "$transaction">,
  input: Person & {
    botId: string;
    rule: string;
    words: string;
    sourceMessageId: string;
    sourceThreadId: string;
    fromPrivateChat: boolean;
  },
): Promise<{ status: "saved" | "known"; rule: RunOwnerRule } | { status: "full" }> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`owner-rule:${input.botId}:${input.userId}`}, 0))::text AS "lock"`;
    const saved = await tx.ownerRule.findMany({
      where: { spaceId: input.spaceId, botId: input.botId, userId: input.userId },
      select: RULE_SELECT,
    });
    const same = saved.find((row) => row.rule === input.rule);
    if (same) return { status: "known" as const, rule: same };
    if (saved.length >= OWNER_RULES_MAX) return { status: "full" as const };
    const rule = await tx.ownerRule.create({ data: input, select: RULE_SELECT });
    return { status: "saved" as const, rule };
  });
}

/** The rules a run of this person with this bot is held to, oldest first. */
export function runOwnerRules(
  prisma: Pick<PrismaClient, "ownerRule">,
  run: Person & { botId: string },
): Promise<RunOwnerRule[]> {
  return prisma.ownerRule.findMany({
    where: { spaceId: run.spaceId, botId: run.botId, userId: run.userId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: RULE_SELECT,
  });
}

/** Every rule the person has in this Space, newest first, with the bot each belongs to. */
export function listOwnerRules(prisma: Pick<PrismaClient, "ownerRule">, person: Person) {
  return prisma.ownerRule.findMany({
    where: { spaceId: person.spaceId, userId: person.userId, bot: { archivedAt: null } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: { bot: { select: { name: true } } },
  });
}

/** Only the person a rule belongs to removes it; anyone else's id is as good as none. */
export async function removeOwnerRule(
  prisma: Pick<PrismaClient, "ownerRule">,
  person: Person,
  id: string,
): Promise<void> {
  await prisma.ownerRule.deleteMany({
    where: { id, spaceId: person.spaceId, userId: person.userId },
  });
}
