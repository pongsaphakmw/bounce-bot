import * as z from "zod";
import { Id } from "../ids.js";

/** One account that needs a new sign-in, with the active routines that wait on it. */
export const RoutineAccountWarningSchema = z.object({
  /** `app` is an MCP server account, `model` a model connection. */
  kind: z.enum(["app", "model"]),
  /** The MCP server's or the model connection's id. */
  accountId: Id,
  name: z.string(),
  /** The model provider of a `model` account, for opening its settings. */
  provider: z.string().optional(),
  /** False for a shared account only an organization admin may sign in again. */
  canRepair: z.boolean(),
  routineIds: z.array(Id).min(1),
});
export type RoutineAccountWarning = z.infer<typeof RoutineAccountWarningSchema>;
