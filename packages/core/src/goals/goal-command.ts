import { GOAL_CONDITION_MAX_LENGTH, GOAL_VERIFY_COMMAND_MAX_LENGTH } from "@rakazo/contracts";

export type GoalCommand =
  | { kind: "set"; condition: string; verifyCommand?: string }
  | { kind: "status" }
  | { kind: "clear" }
  | { kind: "resume" }
  | { kind: "invalid"; reason: "condition_too_long" | "verify_too_long" | "no_condition" };

const CLEAR_WORDS = new Set(["clear", "stop", "off", "reset", "none", "cancel"]);
const GOAL_PREFIX = /^\/goal(?:\s+|$)/i;
const VERIFY_LINE = /^verify:\s*(.*)$/i;

/**
 * `/goal <condition>` sets a goal, with an optional last line `verify: <command>` whose exit
 * status must also be zero. `/goal` alone asks for its state; `/goal clear` (or stop, off, reset,
 * none, cancel) removes it and `/goal resume` continues a paused one. Null for any other text.
 */
export function parseGoalCommand(text: string): GoalCommand | null {
  const trimmed = text.trim();
  if (!GOAL_PREFIX.test(trimmed)) return null;
  const body = trimmed.replace(GOAL_PREFIX, "").trim();
  if (!body) return { kind: "status" };
  const word = body.toLowerCase();
  if (CLEAR_WORDS.has(word)) return { kind: "clear" };
  if (word === "resume") return { kind: "resume" };
  const lines = body.split("\n");
  const verify = VERIFY_LINE.exec(lines.at(-1)!.trim());
  const condition = (verify ? lines.slice(0, -1).join("\n") : body).trim();
  const verifyCommand = verify?.[1]?.trim();
  if (!condition) return { kind: "invalid", reason: "no_condition" };
  if (condition.length > GOAL_CONDITION_MAX_LENGTH)
    return { kind: "invalid", reason: "condition_too_long" };
  if (verifyCommand && verifyCommand.length > GOAL_VERIFY_COMMAND_MAX_LENGTH)
    return { kind: "invalid", reason: "verify_too_long" };
  return { kind: "set", condition, ...(verifyCommand ? { verifyCommand } : {}) };
}
