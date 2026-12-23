import { assertWebPushSubscription } from "@rakazo/adapters";
import type { WebPushSubscription } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { RouterDeps } from "../router.js";

type WebPushDeps = Pick<RouterDeps, "pushTokens" | "webPushKeys">;

const unavailable = () => new ClientError("NOT_FOUND", "Browser notifications are unavailable.");

/** The key this server's browsers subscribe with. */
export async function webPushKey({ webPushKeys }: WebPushDeps) {
  if (!webPushKeys) throw unavailable();
  return { publicKey: (await webPushKeys.current()).publicKey };
}

/** Saves the calling session's browser, so it gets this account's notifications while closed. */
export async function registerWebPush(
  deps: WebPushDeps,
  context: { actor: { userId: string }; sessionId?: string },
  { publicKey, ...subscription }: WebPushSubscription & { publicKey: string },
) {
  if (!deps.pushTokens.saveWeb) throw unavailable();
  if (publicKey !== (await webPushKey(deps)).publicKey)
    throw new ClientError("CONFLICT", "Turn notifications on again in this browser.");
  await assertWebPushSubscription(subscription);
  // A registration that lost a race with sign-out answers as signed out.
  if (
    !context.sessionId ||
    !(await deps.pushTokens.saveWeb(
      context.actor.userId,
      subscription,
      publicKey,
      context.sessionId,
    ))
  )
    throw new ClientError("UNAUTHORIZED", "Sign in again to receive notifications.");
  return { ok: true as const };
}
