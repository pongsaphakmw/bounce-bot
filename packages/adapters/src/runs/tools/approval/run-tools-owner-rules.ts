import {
  OWNER_RULE_MAX_LENGTH,
  OWNER_RULE_WORDS_MAX_LENGTH,
  OWNER_RULES_MAX,
  sliceGraphemes,
} from "@rakazo/contracts";
import { redactSecrets, typedByAuthor } from "@rakazo/core";
import { looksLikeCredential } from "@rakazo/core/credentials";
import { accountPreferencesChangesScope, saveOwnerRule } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  RULE_CONTAINS_CREDENTIALS,
  RULE_KNOWN_NOTE,
  RULE_NEEDS_BOTH,
  RULE_NOT_IN_MESSAGE,
  RULE_ONLY_IN_CHAT,
  RULE_SAVED_NOTE,
  rulesFull,
  ruleTooLong,
} from "../../../approvals/owner-rules.prompt.js";
import { ownParagraphHolding } from "../../../runtime/context/history-limits.js";
import type { RunContext } from "../../assembly/run-context.js";
import { publishMessage } from "../../assembly/run-messages.js";
import { isSubagentToolExecution } from "../../lifecycle/run-effects.js";
import { answeredByRun } from "../../turn/request-list.js";
import type { ToolCall, ToolHandlers } from "../run-tool-gate.js";

/**
 * Saves a limit the person set, in the model's wording, with their own words it came from. The
 * words are what makes it theirs: they must stand in a message they typed that this run answers, so
 * nothing the bot read, and no older message, can be passed off as a new wish.
 */
async function saveRule(ctx: RunContext, call: ToolCall) {
  const { deps, run, bot, thread } = ctx;
  if (isSubagentToolExecution(call.executionId)) return call.finish({ error: RULE_ONLY_IN_CHAT });
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const rule = text(call.args.rule).replace(/\s+/g, " ");
  const quote = text(call.args.quote);
  if (!rule || !quote) return call.finish({ error: RULE_NEEDS_BOTH });
  if (rule.length > OWNER_RULE_MAX_LENGTH)
    return call.finish({ error: ruleTooLong(OWNER_RULE_MAX_LENGTH) });
  const secret = (value: string) =>
    looksLikeCredential(value) || redactSecrets(value, ctx.secrets) !== value;
  const messages = await deps.prisma.message.findMany({
    where: answeredByRun(ctx),
    orderBy: { seq: "desc" },
    select: {
      id: true,
      seq: true,
      role: true,
      authorUserId: true,
      blocks: true,
      clientNonce: true,
    },
  });
  const source = messages
    .filter((message) => typedByAuthor(message.clientNonce))
    .flatMap((message) => {
      const paragraph = ownParagraphHolding(message, quote);
      return paragraph ? [{ message, paragraph }] : [];
    })[0];
  if (!source) return call.finish({ error: RULE_NOT_IN_MESSAGE });
  const words = sliceGraphemes(
    source.paragraph.length > OWNER_RULE_WORDS_MAX_LENGTH ? quote : source.paragraph,
    OWNER_RULE_WORDS_MAX_LENGTH,
  );
  if (secret(rule) || secret(words)) return call.finish({ error: RULE_CONTAINS_CREDENTIALS });
  const result = await saveOwnerRule(deps.prisma, {
    spaceId: run.spaceId,
    botId: bot.id,
    userId: run.userId,
    rule,
    words,
    sourceMessageId: source.message.id,
    sourceThreadId: thread.id,
    fromPrivateChat: Boolean(ctx.privateMemberUserId),
  });
  if (result.status === "full") return call.finish({ error: rulesFull(OWNER_RULES_MAX) });
  if (result.status === "known") return call.finish({ ok: true, note: RULE_KNOWN_NOTE });
  await publishMessage(deps, run, "bot", [
    {
      kind: "ask",
      text: "Rule saved",
      detail: rule,
      status: "answered",
      savedRule: { id: result.rule.id, userId: run.userId },
    },
  ]).catch((error) => getLogger().error("saved rule card", error));
  await deps.events.publishSpaceChange?.(accountPreferencesChangesScope(run.userId), "preferences");
  return call.finish({ ok: true, note: RULE_SAVED_NOTE });
}

export const ownerRuleTools: ToolHandlers = { save_rule: saveRule };
