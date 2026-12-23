import { createHash } from "node:crypto";
import type { NotificationMessage } from "@rakazo/adapter-kit";
import type { WebPushMessage, WebPushSubscription } from "@rakazo/contracts";
import { chatAlertNeedsAttention } from "@rakazo/contracts";
import { ClientError, isRetryableError, parseRetryAfter, retry } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { isEgressRefused } from "../../network/network-address.js";
import type { SafeWebFetchOptions } from "../../web/web-ssrf.js";
import { assertPublicHttpsUrl, fetchSafeHttpRequest, WebHttpError } from "../../web/web-ssrf.js";
import type { BrowserPushProvider } from "../expo-push.js";
import { capped, MAX_PUSH_BODY_CHARS, MAX_PUSH_TITLE_CHARS } from "../expo-push.js";
import type { WebPushTarget } from "../push-token-store.js";
import { encryptWebPush, usableWebPushKeys, webPushAuthorization } from "./web-push-crypto.js";
import type { WebPushKeyPair, WebPushKeys } from "./web-push-keys.js";

const PUSH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 4 * 1024;
const RETRY_DELAYS_MS = [1_000, 2_000];
/** How long a push service keeps an alert for a browser it cannot reach, such as a closed laptop. */
const KEEP_FOR_OFFLINE_BROWSER_S = 24 * 60 * 60;
/** Apple turns down a sender that signs anew more than once an hour; no service takes over a day. */
const AUTHORIZATION_REUSE_MS = 6 * 60 * 60_000;
const AUTHORIZATION_VALID_MS = 12 * 60 * 60_000;
/** Browsers use a handful of push services; the addresses come from clients, so there is a cap. */
const MAX_AUTHORIZATIONS = 100;
/** Names the software to a push service when this server has no public address of its own. */
const DEFAULT_CONTACT = "https://github.com/elie222/rakazo";

type Egress = Pick<SafeWebFetchOptions, "fetch" | "resolveHostname">;

/**
 * Refuses a subscription no push could be sent to. The address comes from the client, so it must
 * be a public HTTPS one; each push checks it again as it connects.
 */
export async function assertWebPushSubscription(
  subscription: WebPushSubscription,
  resolveHostname?: Egress["resolveHostname"],
): Promise<void> {
  const refused = () =>
    new ClientError("BAD_REQUEST", "This browser's push service cannot be used.");
  if (!usableWebPushKeys(subscription)) throw refused();
  await assertPublicHttpsUrl(subscription.endpoint, refused, resolveHostname);
}

/** Notifications for browsers and the installed web app while closed, by standard Web Push. */
export class WebPushProvider implements BrowserPushProvider {
  private readonly contact: string;
  private readonly authorizations = new Map<
    string,
    { publicKey: string; value: string; signedAt: number }
  >();

  constructor(
    private readonly keys: Pick<WebPushKeys, "current">,
    private readonly options: {
      webOrigin?: string;
      egress?: Egress;
      retryDelaysMs?: readonly number[];
    } = {},
  ) {
    const origin = options.webOrigin;
    this.contact = origin?.startsWith("https://") ? origin : DEFAULT_CONTACT;
  }

  async send(
    target: WebPushTarget,
    message: NotificationMessage,
    spaceId: string,
    signal?: AbortSignal,
  ): Promise<"sent" | "invalid" | "failed"> {
    const keys = await this.keys.current();
    // The browser accepts only the key it subscribed with, and that one is gone.
    if (target.publicKey !== keys.publicKey) return "invalid";
    const request = {
      method: "POST",
      headers: {
        authorization: this.authorization(keys, new URL(target.endpoint).origin),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(KEEP_FOR_OFFLINE_BROWSER_S),
        urgency: chatAlertNeedsAttention(message.kind) ? "high" : "normal",
        topic: topicFor(message),
      },
      body: encryptWebPush(JSON.stringify(webPushMessage(message, spaceId)), target),
    };
    const retryDelaysMs = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    try {
      await retry(
        async () => {
          const { status, headers } = await fetchSafeHttpRequest(target.endpoint, request, {
            ...this.options.egress,
            timeoutMs: PUSH_TIMEOUT_MS,
            maxBytes: MAX_RESPONSE_BYTES,
            allowedPorts: [443],
            signal,
          });
          if (status < 200 || status >= 300)
            throw new WebHttpError(status, parseRetryAfter(headers.get("retry-after")));
        },
        {
          attempts: retryDelaysMs.length + 1,
          delayMs: retryDelaysMs,
          retryable: (error) => !isEgressRefused(error) && isRetryableError(error),
          signal,
        },
      );
      return "sent";
    } catch (error) {
      if (error instanceof WebHttpError && (error.status === 404 || error.status === 410))
        return "invalid";
      // The address alone is enough to push to that browser, so only its host is logged.
      getLogger().warn("web.push_failed", { host: new URL(target.endpoint).hostname, error });
      return "failed";
    }
  }

  private authorization(keys: WebPushKeyPair, audience: string): string {
    const now = Date.now();
    const saved = this.authorizations.get(audience);
    if (saved?.publicKey === keys.publicKey && now - saved.signedAt < AUTHORIZATION_REUSE_MS)
      return saved.value;
    const value = webPushAuthorization(keys, {
      audience,
      contact: this.contact,
      expiresAt: now + AUTHORIZATION_VALID_MS,
    });
    this.authorizations.delete(audience);
    this.authorizations.set(audience, { publicKey: keys.publicKey, value, signedAt: now });
    if (this.authorizations.size > MAX_AUTHORIZATIONS)
      this.authorizations.delete(this.authorizations.keys().next().value!);
    return value;
  }
}

/** The text a phone's push shows, and only ids beside it: the browser builds the link itself. */
function webPushMessage(message: NotificationMessage, spaceId: string): WebPushMessage {
  return {
    kind: message.kind,
    title: capped(message.title, MAX_PUSH_TITLE_CHARS),
    body: capped(message.body, MAX_PUSH_BODY_CHARS),
    botId: message.botId,
    threadId: message.threadId,
    messageId: message.messageId,
    groupId: message.groupId,
    externalConversationId: message.externalConversationId,
    ...(spaceId ? { spaceId } : {}),
    badge: message.badge,
  };
}

/** A newer alert of the same kind replaces one the push service still holds for this chat. */
function topicFor({ threadId, kind }: NotificationMessage): string {
  return createHash("sha256").update(`${threadId}:${kind}`).digest("base64url").slice(0, 32);
}
