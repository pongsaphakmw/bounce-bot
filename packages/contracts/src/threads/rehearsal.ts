import * as z from "zod";
import { ApprovalCardOutcome } from "./approval-outcome.js";

/** A step a rehearsal did not carry out, in the words of the approval card for that step. */
const HeldStepSchema = z.object({
  title: z.string(),
  detail: z.string().optional(),
  outcome: ApprovalCardOutcome.optional().catch(undefined),
});
export type HeldStep = z.infer<typeof HeldStepSchema>;

export const RehearsalListSchema = z.object({
  held: z.array(HeldStepSchema),
  /** Steps held back past the last one listed. */
  more: z.number().int().positive().optional(),
});
export type RehearsalList = z.infer<typeof RehearsalListSchema>;
