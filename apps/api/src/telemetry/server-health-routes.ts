import { requireAdmin } from "../auth/admins.js";
import type { RouterContext } from "../routes/context.js";
import { serverProblems } from "./server-health.js";

export function serverHealthRoutes({ deps, authed }: RouterContext) {
  return {
    serverHealth: authed.serverHealth.handler(async ({ context }) => {
      await requireAdmin(deps, context.actor.userId);
      return serverProblems(deps);
    }),
  };
}
