import { containsSecret, flatProductText, redactSecrets } from "@rakazo/core";
import { z } from "zod";
import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import { nextStepsArgs, SUGGEST_NEXT_STEPS } from "./next-steps.tool-definition.js";

/** Characters a reader cannot see, except those that join letters or pick how an emoji is drawn. */
const UNSEEN = /(?!\u200C|\u200D|\uFE0E|\uFE0F)\p{Default_Ignorable_Code_Point}/gu;

/**
 * A step as its card shows it: one line of visible text without the run's secrets. Pressing sends
 * exactly this, so text the person could not see never reaches the bot in their name.
 */
export function shownStep(text: string, secrets: string[]): string | undefined {
  const shown = flatProductText(redactSecrets(text, secrets).replace(UNSEEN, ""));
  const visible = shown && redactSecrets(shown, secrets);
  return visible && /[\p{L}\p{N}]/u.test(visible) && !containsSecret(visible, secrets)
    ? visible
    : undefined;
}

export const nextStepsTools: ToolHandlers = {
  /** Only notes the steps for the reply, which shows them. Nothing here can start one. */
  async [SUGGEST_NEXT_STEPS](ctx, call) {
    const input = nextStepsArgs.safeParse(call.args);
    if (!input.success) return call.finish({ error: z.prettifyError(input.error) });
    if (!ctx.source.meetingChat)
      return call.finish({ error: "Next steps can only be shown in this bot’s own chat." });
    const steps = input.data.items.flatMap((item) => shownStep(item, ctx.secrets) ?? []);
    if (!steps.length) return call.finish({ error: "No step has readable text." });
    ctx.state.reply.nextSteps = steps;
    return call.finish({ ok: true, shown: steps.length });
  },
};
