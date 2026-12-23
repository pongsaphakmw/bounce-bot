import type { DescribeOutcome, ToolBatch } from "@rakazo/adapter-kit";
import type { ApprovalOutcomeAction } from "@rakazo/contracts";
import { APPROVAL_OUTCOME_NAME_MAX, ApprovalCardOutcome, sliceGraphemes } from "@rakazo/contracts";
import { isRecord, redactSecrets } from "@rakazo/core";
import { builtinIsPermanent, builtinOutcome } from "./builtin-outcomes.js";

/**
 * What approving this call does, for the card's title, or undefined when its arguments leave any
 * of it open. Built only from those arguments, the same ones the approval is bound to.
 */
export function approvalOutcome(
  toolName: string,
  args: Record<string, unknown>,
  secrets: string[],
  /** A connected app's tool, in words, and what it says its calls do. */
  connector: { tool?: string; describe?: DescribeOutcome; batch?: ToolBatch },
): ApprovalCardOutcome | undefined {
  const { tool, batch, describe = builtinOutcome(toolName) } = connector;
  const action = batch ? batchOutcome(batch, args) : describe?.(args);
  if (!action) return undefined;
  return ApprovalCardOutcome.safeParse({
    action: shownValues(action, secrets),
    ...(tool ? { tool } : {}),
    ...(builtinIsPermanent(toolName) ? { permanent: true } : {}),
  }).data;
}

/** One line for the whole batch, only when every entry is readable and all do the same thing. */
function batchOutcome(
  batch: ToolBatch,
  args: Record<string, unknown>,
): ApprovalOutcomeAction | undefined {
  const items = args[batch.items];
  if (!Array.isArray(items)) return undefined;
  let whole: ApprovalOutcomeAction | undefined;
  for (const item of items) {
    const entry = isRecord(item) ? item : {};
    const name = entry[batch.action];
    const entryArgs = entry[batch.arguments];
    const describe =
      typeof name === "string" && Object.hasOwn(batch.outcomes ?? {}, name.trim())
        ? batch.outcomes?.[name.trim()]
        : undefined;
    const action = isRecord(entryArgs) ? describe?.(entryArgs) : undefined;
    whole = whole && action ? together(whole, action) : action;
    if (!whole) return undefined;
  }
  return whole;
}

function together(
  one: ApprovalOutcomeAction,
  other: ApprovalOutcomeAction,
): ApprovalOutcomeAction | undefined {
  if (one.kind === "send_email" && other.kind === "send_email")
    return { ...one, to: union(one.to, other.to), count: one.count + other.count };
  if (one.kind === "send_message" && other.kind === "send_message" && one.app === other.app)
    return { ...one, to: union(one.to, other.to), count: one.count + other.count };
  if (one.kind === "publish_post" && other.kind === "publish_post" && one.app === other.app)
    return { ...one, count: one.count + other.count };
  return undefined;
}

function union(one: string[], other: string[]): string[] {
  return [...new Set([...one, ...other])];
}

/**
 * Characters that show as nothing, so the line would read differently from what runs, and the
 * quotes that close a name in the line, so a name could go on as if it were the line's own words.
 */
const MISLEADING = /[\p{Cc}\p{Cf}“”„«»「」]|\u034F|\u115F|\u1160|\u3164|\uFFA0/u;

/** Where a call goes. The end of an address decides whose it is, so none is shown cut. */
const ADDRESSES = new Set(["to", "guests", "site", "repository"]);

/**
 * Every text of an outcome as it is shown. A blank one, for a misleading name or an address too
 * long to show, fails its check.
 */
function shownValues(value: unknown, secrets: string[], key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => shownValues(item, secrets, key));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, shownValues(item, secrets, name)]),
    );
  if (typeof value !== "string") return value;
  // Joining lines can put a secret together that was split across them.
  const joined = redactSecrets(value, secrets).replace(/\s+/g, " ").trim();
  const line = redactSecrets(joined, secrets);
  if (MISLEADING.test(line)) return "";
  if (line.length <= APPROVAL_OUTCOME_NAME_MAX) return line;
  return key && ADDRESSES.has(key) ? "" : `${sliceGraphemes(line, APPROVAL_OUTCOME_NAME_MAX)}…`;
}
