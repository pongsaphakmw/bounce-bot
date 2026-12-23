import type { ActionApprovalRule, ApprovalMode } from "@rakazo/core";
import { batchActions, resolveActionApprovalForTools } from "@rakazo/core";
import type { RunContext } from "../runs/assembly/run-context.js";
import { isSubagentToolExecution } from "../runs/lifecycle/run-effects.js";
import type { ApprovalCardOptions } from "./approval-ask.js";
import { buildApprovalAskBlock } from "./approval-ask.js";

/**
 * What the saved rules decide for a call, and whether its card offers "Allow for this task".
 *
 * That answer counts as an Always allow until its run ends, and only for a call whose own card
 * would offer it. So whatever makes a call ask despite Always allow, here or later in the gate,
 * also makes it ask despite this answer; and a saved rule that blocks the call or asks about it
 * decides before the answer is read.
 */
export async function resolveCallApproval(
  ctx: RunContext,
  call: {
    name: string;
    args: Record<string, unknown>;
    executionId: string;
    mode: ApprovalMode;
    /** What the call's card would show. */
    card: ApprovalCardOptions;
    /** Asks, or is checked, unless a rule allows it. */
    gated: boolean;
    /** A person answers this one whatever they allowed before. */
    alwaysAsks: boolean;
    ignoresAllowRules: boolean;
    unidentifiedAction: boolean;
    target: Omit<Parameters<typeof resolveActionApprovalForTools>[0], "rules">;
  },
) {
  const { name, args, card } = call;
  const resolve = async (taskRules: ActionApprovalRule[] = []) => {
    const rules = [...(await ctx.trust.loadApprovalRules()), ...taskRules];
    const resolved = resolveActionApprovalForTools({ ...call.target, rules });
    if (call.unidentifiedAction && resolved.decision === "allow")
      return { ...resolved, decision: "ask" as const };
    if (call.ignoresAllowRules && resolved.source === "always_allow")
      return { ...resolved, source: "default" as const };
    return resolved;
  };
  const saved = await resolve();
  const offersTask =
    saved.decision === "allow" &&
    !call.alwaysAsks &&
    !call.ignoresAllowRules &&
    !isSubagentToolExecution(call.executionId) &&
    !readOneByOne(name, args, card);
  const approval = { resolved: saved, offersTask };
  if (!offersTask || !call.gated || call.mode === "never" || saved.source === "always_allow")
    return approval;
  const taskRules = await ctx.trust.loadTaskRules();
  if (!taskRules.length) return approval;
  const own = buildApprovalAskBlock("", name, args, ctx.secrets, { ...card, offersTask });
  if (own.forTask !== "offered") return approval;
  const covered = await resolve(taskRules);
  return covered.source === "always_allow" ? { resolved: covered, offersTask } : approval;
}

/**
 * Read as written each time: a message to other people, before it goes out, and a routine's
 * changes, whose card shows them only once they are prepared.
 */
const READ_ONE_BY_ONE = new Set([
  "send_email",
  "message_agent",
  "broadcast_team_chat_reply",
  "feedback",
  "schedule_update",
]);

/** A connected app's email, message or post counts too, alone or in a batch. */
function readOneByOne(name: string, args: Record<string, unknown>, card: ApprovalCardOptions) {
  if (READ_ONE_BY_ONE.has(name) || card.outgoingDraft) return true;
  const { batch } = card;
  const drafts = batch?.outgoingDrafts;
  return Boolean(
    drafts && batchActions(batch, args).actions.some((action) => Object.hasOwn(drafts, action)),
  );
}
