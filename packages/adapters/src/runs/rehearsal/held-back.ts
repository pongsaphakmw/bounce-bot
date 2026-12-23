import type { HeldStep, MessageBlock, RehearsalList } from "@rakazo/contracts";
import {
  containsSecret,
  isRehearsalRun,
  redactSecrets,
  rehearsalBlock,
  settledApprovalTitle,
  withHeldStep,
} from "@rakazo/core";
import type { ApprovalCardOptions } from "../../approvals/approval-ask.js";
import { buildApprovalAskBlock, truncate } from "../../approvals/approval-ask.js";
import { ROUTINE_ITEMS_TOOL } from "../../routines/items/routine-items.tool-definition.js";
import type { RunContext } from "../assembly/run-context.js";
import { auditToolCall } from "../tools/run-tool-audit.js";
import { READING_AGENT_TOOLS } from "../tools/run-tool-selection.js";
import { heldBackResult } from "../turn/tool-refusal.js";
import { HELD_IN_REHEARSAL } from "./rehearsal.prompt.js";

const MAX_HELD_DETAIL_LENGTH = 2_000;

/** Whether this call of a built-in tool only reads, going by what its handler does with it. */
export function builtinCallReads(name: string, args: Record<string, unknown>): boolean {
  if (name === ROUTINE_ITEMS_TOOL) return args.operation === "check";
  if (name === "save_page")
    return (
      args.help === true ||
      args.list === true ||
      (Boolean(args.pageId) && Object.keys(args).length === 1)
    );
  return READING_AGENT_TOOLS.has(name);
}

/** The step as its approval card would put it, with the same secrets hidden. */
function heldStep(
  name: string,
  args: Record<string, unknown>,
  secrets: string[],
  card: ApprovalCardOptions,
): HeldStep {
  // An editable draft says only where it goes; its plain card also says what it is.
  const { text, detail, outcome } = buildApprovalAskBlock("", name, args, secrets, {
    ...card,
    allowOutgoingDraft: false,
  });
  return {
    title: settledApprovalTitle(text),
    ...(detail ? { detail: truncate(detail, MAX_HELD_DETAIL_LENGTH) } : {}),
    ...(outcome ? { outcome } : {}),
  };
}

/**
 * Stops a call a rehearsal must not make: it goes on the list the person gets, and the model
 * reads that it was not done. Nobody is asked, so nothing is left allowed.
 */
export async function holdBack(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
  card: ApprovalCardOptions,
) {
  const { reply } = ctx.state;
  reply.heldBack = withHeldStep(reply.heldBack, heldStep(name, args, ctx.secrets, card));
  await auditToolCall(ctx, name, "denied", { reason: "rehearsal" });
  return heldBackResult(HELD_IN_REHEARSAL);
}

/**
 * The list a rehearsal's reply ends with, empty when it held nothing back; no block for any other
 * run. It comes from the calls held back, never from what the model says it did.
 */
export function rehearsalBlocks({
  run,
  state,
  secrets,
}: Pick<RunContext, "run" | "state" | "secrets">): MessageBlock[] {
  if (!isRehearsalRun(run.trigger)) return [];
  const { held, more }: RehearsalList = state.reply.heldBack ?? { held: [] };
  return [
    rehearsalBlock({
      // Hides what only became a secret after its step was held back.
      held: held.map(({ title, detail, outcome }) => ({
        title: redactSecrets(title, secrets),
        ...(detail ? { detail: redactSecrets(detail, secrets) } : {}),
        ...(outcome && !containsSecret(outcome, secrets) ? { outcome } : {}),
      })),
      more,
    }),
  ];
}
