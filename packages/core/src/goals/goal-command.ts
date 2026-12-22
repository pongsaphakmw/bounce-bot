import {
  GOAL_CONDITION_MAX_LENGTH,
  GOAL_VERIFY_COMMAND_MAX_LENGTH,
  parseSpendLimit,
} from "@rakazo/contracts";

export type GoalCommand =
  | { kind: "set"; condition: string; verifyCommand?: string; limitCents?: number }
  | { kind: "status" }
  | { kind: "clear" }
  | { kind: "resume"; limitCents?: number }
  | {
      kind: "invalid";
      reason: "condition_too_long" | "verify_too_long" | "limit_invalid" | "no_condition";
    };

const CLEAR_WORDS = new Set(["clear", "stop", "off", "reset", "none", "cancel"]);
const GOAL_PREFIX = /^\/goal(?:\s+|$)/i;
const SETTING_LINE = /^(verify|limit):\s*(.*)$/i;

/**
 * `/goal <condition>` sets a goal, with optional last lines `verify: <command>`, whose exit status
 * must also be zero, and `limit: <dollars>`, the most the whole goal may spend. `/goal` alone asks
 * for its state; `/goal clear` (or stop, off, reset, none, cancel) removes it and `/goal resume`
 * continues a paused one, with a new `limit:` line if there is one. Null for any other text.
 */
export function parseGoalCommand(text: string): GoalCommand | null {
  const trimmed = text.trim();
  if (!GOAL_PREFIX.test(trimmed)) return null;
  const body = trimmed.replace(GOAL_PREFIX, "").trim();
  if (!body) return { kind: "status" };
  const word = body.toLowerCase();
  if (CLEAR_WORDS.has(word)) return { kind: "clear" };
  const { text: condition, verify: verifyCommand, limit } = lastLineSettings(body);
  const limitCents = limit === undefined ? undefined : parseSpendLimit(limit);
  if (limit !== undefined && !limitCents) return { kind: "invalid", reason: "limit_invalid" };
  if (condition.toLowerCase() === "resume" && verifyCommand === undefined)
    return { kind: "resume", ...(limitCents ? { limitCents } : {}) };
  if (!condition) return { kind: "invalid", reason: "no_condition" };
  if (condition.length > GOAL_CONDITION_MAX_LENGTH)
    return { kind: "invalid", reason: "condition_too_long" };
  if (verifyCommand && verifyCommand.length > GOAL_VERIFY_COMMAND_MAX_LENGTH)
    return { kind: "invalid", reason: "verify_too_long" };
  return {
    kind: "set",
    condition,
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(limitCents ? { limitCents } : {}),
  };
}

/** Takes the `verify:` and `limit:` lines off the end, in either order and one of each. */
function lastLineSettings(body: string): { text: string; verify?: string; limit?: string } {
  const settings: { verify?: string; limit?: string } = {};
  let text = body;
  for (;;) {
    const lineStart = text.lastIndexOf("\n") + 1;
    const line = SETTING_LINE.exec(text.slice(lineStart).trim());
    const name = line?.[1]?.toLowerCase() as "verify" | "limit" | undefined;
    if (!name || settings[name] !== undefined) return { text, ...settings };
    settings[name] = line![2]!.trim();
    text = text.slice(0, lineStart).trim();
  }
}
