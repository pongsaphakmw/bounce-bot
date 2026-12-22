import { BotSecretAuth } from "@rakazo/contracts";
import { isGoalRun } from "../../goals/goal-advance.js";

/**
 * Whether filling this saved login asks the user first: it is set to, or this is a goal's own turn.
 * Nobody sent that turn, and its task quotes the goal check, which may carry outside text.
 */
export function loginAsksFirst<Item extends { policy: string; auth: unknown }>(
  item: Item | undefined,
  run: Parameters<typeof isGoalRun>[0],
): item is Item {
  if (!item || BotSecretAuth.safeParse(item.auth).data?.type !== "login") return false;
  return item.policy === "ask" || (item.policy !== "off" && isGoalRun(run));
}
