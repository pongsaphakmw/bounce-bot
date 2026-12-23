import * as z from "zod";

export const MAX_NEXT_STEPS = 8;
/** What a bot may suggest: one plain sentence. */
export const NEXT_STEP_SUGGESTION_MAX_LENGTH = 200;
/** What a person may make of it before starting it. */
export const NEXT_STEP_TEXT_MAX_LENGTH = 2_000;

/**
 * A follow-up the person can start. `text` is all that is shown and all that is sent, so the step
 * carries nothing else a run could act on.
 */
export const NextStepSchema = z.object({
  text: z.string().min(1).max(NEXT_STEP_TEXT_MAX_LENGTH),
  started: z.literal(true).optional(),
});
export type NextStep = z.infer<typeof NextStepSchema>;
