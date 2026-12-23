import type { ConnectorTool } from "@rakazo/adapter-kit";
import { MAX_NEXT_STEPS, NEXT_STEP_SUGGESTION_MAX_LENGTH } from "@rakazo/contracts";
import { z } from "zod";

export const SUGGEST_NEXT_STEPS = "suggest_next_steps";

export const nextStepsArgs = z.strictObject({
  items: z
    .array(z.string().trim().min(1).max(NEXT_STEP_SUGGESTION_MAX_LENGTH))
    .min(1)
    .max(MAX_NEXT_STEPS)
    .describe(
      "Requests the user could send you, one plain sentence each, naming who and by when if it was said, such as “Email Sam the revised quote by Friday”. Put (?) after a name, number or date you are unsure of.",
    ),
});

export const nextStepsTool: ConnectorTool = {
  name: SUGGEST_NEXT_STEPS,
  description:
    "Show a meeting's follow-ups on a card under your reply. It starts nothing: the user starts each one.",
  inputSchema: z.toJSONSchema(nextStepsArgs, { io: "input" }),
};
