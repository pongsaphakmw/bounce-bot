import * as z from "zod";
import { Id } from "../ids.js";

/** One account that needs a new sign-in, with the active routines that wait on it. */
export const RoutineAccountWarningSchema = z.object({
  /** `app` is an MCP server or integration account, `model` a model connection. */
  kind: z.enum(["app", "model"]),
  /** The id of the MCP server, the app connection or the model connection. */
  accountId: Id,
  name: z.string(),
  /** Set for an app connected through an integration provider, signed in from Your apps. */
  connectorId: z.string().optional(),
  /** The model provider of a `model` account, for opening its settings. */
  provider: z.string().optional(),
  /** False for a shared account only an organization admin may sign in again. */
  canRepair: z.boolean(),
  routineIds: z.array(Id).min(1),
});
export type RoutineAccountWarning = z.infer<typeof RoutineAccountWarningSchema>;
