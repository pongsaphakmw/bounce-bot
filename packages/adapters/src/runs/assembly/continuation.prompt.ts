import { automated } from "../../messaging/automated-messages.prompt.js";

// Sent in the user's role, so marked as automated: otherwise models read it as the user
// telling them never to stop, and keep going instead of asking.
export const SILENT_TOOL_CONTINUATION_PROMPT = automated(
  "Your last turn ended right after a tool result, without a reply. Continue the original task from the latest tool result. If you need information or a decision from the user, ask them instead of guessing; otherwise use any remaining tools needed, then give the user the final answer.",
);
// Sent after a reply was cut off by a dropped connection; the cut text is the previous turn.
export const CUT_REPLY_CONTINUATION_PROMPT = automated(
  "Your previous reply was cut off by a connection error. Continue exactly where it stopped, mid-word if needed, without repeating anything.",
);
/**
 * Sent after a reply ran out of output room. Models don't reliably tell a finished last word
 * from a cut one, or keep the space before the next word, so the continuation starts by
 * repeating the reply's last words, quoted here, and the join drops that repeat.
 */
export function cutReplyAtLimitPrompt(cut: string): string {
  const end = cut.trimEnd().slice(-200);
  const words = /(?:\S+\s+){0,5}\S+$/.exec(end)?.[0] ?? end;
  // Escaped so a quote mark in the reply can't end the quote early; line breaks stay as they
  // are, for the model to repeat them.
  const suffix = words.slice(-80);
  const first = suffix.charCodeAt(0);
  const intact = first >= 0xdc00 && first <= 0xdfff ? suffix.slice(1) : suffix;
  const quoted = intact.replace(/["\\]/g, "\\$&");
  return automated(
    `Your previous reply hit the output limit. It ended with: "${quoted}" Continue it: start by repeating those last words exactly, then carry on without repeating anything else.`,
  );
}
export const SILENT_ALLOWED_TOOL_CONTINUATION_PROMPT = automated(
  "Your last turn ended right after a tool result, without a reply. Continue the original task from the latest tool result. If you need information or a decision from the user, ask them instead of guessing, even if you were told to stay silent. Otherwise, if you were instructed to stay silent when there is nothing to report, follow that instruction for the entire final assistant reply; if not, use any remaining tools needed, then give the user the final answer.",
);
// Sent once a run has made all the tool calls it may; its next reply is the result it hands back.
export const WRAP_UP_PROMPT = automated(
  "You have used all the tool calls this task allows. Do not call more tools. Reply now with your result: what you found or did, and what is still unfinished.",
);
export const WRAP_UP_SKIPPED_TOOL_RESULT =
  "Not run: this task has used all its tool calls. Reply with your result instead.";

// Sent once, when the next model call no longer fits the run's or the goal's spending limit.
export const SPEND_LIMIT_CLOSING_PROMPT = automated(
  "The spending limit is reached, so this turn ends here. Do not call tools. Reply once, briefly: that the limit was reached, what is done and what is left.",
);
export const SPEND_LIMIT_SKIPPED_TOOL_RESULT =
  "Not run: the spending limit is reached. Reply briefly with that, what is done and what is left.";

/**
 * Sent when the model ends its turn while its own work_plan still lists open steps. The steps are
 * the model's words, quoted so one cannot read as a new instruction.
 */
export function openWorkContinuationPrompt(steps: readonly string[]): string {
  return automated(
    `Your plan still has open steps: ${steps.map((step) => JSON.stringify(step)).join(", ")}. Continue with them now. If a step cannot be done or needs a decision from the user, say so and stop. Otherwise finish them, mark them done with work_plan, then give the final answer.`,
  );
}
