import { accountPreferencesChangesScope, listOwnerRules, removeOwnerRule } from "@rakazo/db";
import type { RouterContext } from "./context.js";

/** The rules bots saved from the person's own words. Only a bot's tool adds one, never a call here. */
export function ownerRulesRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    ownerRules: {
      list: authed.ownerRules.list.handler(async ({ context }) => {
        const rows = await listOwnerRules(deps.prisma, context.actor);
        return rows.map(({ id, botId, bot, rule, words, createdAt }) => ({
          id,
          botId,
          botName: bot.name,
          rule,
          words,
          createdAt: createdAt.toISOString(),
        }));
      }),
      remove: authed.ownerRules.remove.handler(async ({ context, input }) => {
        const { userId } = context.actor;
        await removeOwnerRule(deps.prisma, context.actor, input.id);
        await deps.events.publishSpaceChange?.(
          accountPreferencesChangesScope(userId),
          "preferences",
        );
        return { ok: true as const };
      }),
    },
  };
}
