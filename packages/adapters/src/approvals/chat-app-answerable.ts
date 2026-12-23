import type { MessageBlock } from "@rakazo/contracts";
import { batchActions, resolveActionApprovalForTools } from "@rakazo/core";
import type { ApprovalCardOptions } from "./approval-ask.js";
import { buildApprovalAskBlock, unparsedArguments } from "./approval-ask.js";
import { RULE_MAY_BREAK_REASON, RULES_UNCHECKED_REASON } from "./owner-rule-reasons.js";

/**
 * Our own tools a linked chat app may ask about. Everything they do is in the text of their card,
 * and none of them pays, uses a secret, takes over a computer, removes something for good, or
 * changes instructions, rules or routines. A new tool stays in the app until it is named here.
 */
const ANSWERABLE_BUILTINS: ReadonlySet<string> = new Set([
  "cloud_agent_launch",
  "create_calendar_event",
  "create_note",
  "create_reminder",
  "draft_mac_mail",
  "generate_image",
  "generate_video",
  "send_email",
  "web_fetch",
]);

/** Whether a linked chat app may ask about this kind of call at all, whatever its card shows. */
export function chatAppMayAskAbout(
  name: string,
  viaConnector: boolean,
  target: Omit<Parameters<typeof resolveActionApprovalForTools>[0], "rules">,
): boolean {
  if (!viaConnector) return ANSWERABLE_BUILTINS.has(name);
  // A payment through a connected app is one wherever a rule about purchases would match it.
  const purchases = { effect: "deny", matchKind: "category", matchValue: "purchase" } as const;
  return resolveActionApprovalForTools({ ...target, rules: [purchases] }).decision !== "deny";
}

/**
 * Marks an approval a linked chat app may offer to answer: the card's own text is all the call
 * does, with nothing cut or redacted, and no warning that needs the card.
 */
export function withChatAppAnswer(
  block: Extract<MessageBlock, { kind: "ask" }>,
  toolName: string,
  args: Record<string, unknown>,
  options: ApprovalCardOptions,
): Extract<MessageBlock, { kind: "ask" }> {
  const { brokenRule, summary, batch, reviewReason } = options;
  const warned =
    Boolean(brokenRule) ||
    Boolean(block.outcome?.permanent) ||
    reviewReason === RULES_UNCHECKED_REASON ||
    reviewReason === RULE_MAY_BREAK_REASON;
  if (!options.chatAppMayAsk || warned || summary) return block;
  if ([block.text, block.detail].some((text) => text?.endsWith("…"))) return block;
  if (batch && !readable(batch, args)) return block;
  // Built again with nothing to hide, a card that had something redacted comes out different.
  const plain = buildApprovalAskBlock(block.approvalEffectId ?? "", toolName, args, [], options);
  return JSON.stringify(plain) === JSON.stringify(block)
    ? { ...block, chatAppMayAnswer: true }
    : block;
}

/** Every entry of a batch names its action, with arguments the card can read. */
function readable(
  batch: NonNullable<ApprovalCardOptions["batch"]>,
  args: Record<string, unknown>,
): boolean {
  const value = args[batch.items];
  const items = Array.isArray(value) ? value : [value];
  return (
    batchActions(batch, args).complete &&
    items.every((item) => unparsedArguments(item, batch) === undefined)
  );
}
