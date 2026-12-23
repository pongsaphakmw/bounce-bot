import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  cancelResponseBody,
  deadlineSignal,
  parseRetryAfter,
  readJsonObjectWithin,
  readResponseWithin,
  retry,
} from "@rakazo/core";
import { MESSAGING_SEND_TIMEOUT_MS } from "../../../messaging/messaging-platform-descriptor.js";

/** https://developers.line.biz/en/reference/messaging-api/ */
const LINE_API = "https://api.line.me";
/** Message content is served from its own host. */
const LINE_DATA_API = "https://api-data.line.me";

/** Time one inbound file download may take, waits for preparation included. */
const CONTENT_TIMEOUT_MS = 10 * 60_000;
/** LINE answers 202 while a large video or sound file is still being prepared. */
const CONTENT_ATTEMPTS = 10;
const CONTENT_RETRY_MS = 3_000;
const JSON_MAX_BYTES = 64 * 1024;

export class LineApiError extends Error {
  override readonly name = "LineApiError";
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

/** The month's messages are used up; only a reply to a fresh message still goes out. */
export function isLineQuotaError(error: unknown): boolean {
  return (
    error instanceof LineApiError && error.status === 429 && error.message.includes("monthly limit")
  );
}

/** Sending the same request again cannot succeed. */
export function isPermanentLineError(error: unknown): boolean {
  if (!(error instanceof LineApiError)) return false;
  return (
    isLineQuotaError(error) || error.status === 400 || error.status === 403 || error.status === 404
  );
}

/** `x-line-signature` is the base64 HMAC-SHA256 of the raw body under the channel secret. */
export function verifyLineSignature(rawBody: string, signature: string | null, secret: string) {
  if (!signature || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const provided = Buffer.from(signature, "base64");
  return provided.byteLength === expected.byteLength && timingSafeEqual(provided, expected);
}

/** A push repeated under the same key arrives once; LINE takes it as a UUID. */
function retryKey(key: string): string {
  const hex = createHash("sha256").update(key).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

class ContentNotReady extends Error {}

export interface LineApiConfig {
  accessToken: string;
  fetch?: typeof globalThis.fetch | undefined;
  contentRetryMs?: number | undefined;
}

/** The few Messaging API calls this app makes, over plain HTTP. */
export class LineApi {
  constructor(private readonly config: LineApiConfig) {}

  async reply(replyToken: string, text: string): Promise<string> {
    return this.send("/v2/bot/message/reply", { replyToken, messages: [textMessage(text)] });
  }

  async push(to: string, text: string, idempotencyKey?: string): Promise<string> {
    return this.send(
      "/v2/bot/message/push",
      { to, messages: [textMessage(text)] },
      idempotencyKey ? retryKey(idempotencyKey) : undefined,
    );
  }

  async startLoading(chatId: string): Promise<void> {
    const response = await this.call(`${LINE_API}/v2/bot/chat/loading/start`, {
      chatId,
      loadingSeconds: 60,
    });
    if (!response.ok) throw await apiError(response);
  }

  async profileName(userId: string, signal: AbortSignal): Promise<string | undefined> {
    const body = await this.getJson(`/v2/bot/profile/${encodeURIComponent(userId)}`, signal);
    return typeof body.displayName === "string" ? body.displayName : undefined;
  }

  /** The account's "@…" id, which people add or open it by. */
  async basicId(signal: AbortSignal): Promise<string | undefined> {
    const body = await this.getJson("/v2/bot/info", signal);
    return typeof body.basicId === "string" ? body.basicId : undefined;
  }

  async content(messageId: string, maxBytes: number): Promise<Buffer> {
    const signal = deadlineSignal(CONTENT_TIMEOUT_MS);
    const url = `${LINE_DATA_API}/v2/bot/message/${encodeURIComponent(messageId)}/content`;
    return retry(
      async () => {
        const response = await (this.config.fetch ?? fetch)(url, {
          headers: this.headers(),
          signal,
        });
        if (response.status === 202) {
          cancelResponseBody(response);
          throw new ContentNotReady("LINE is still preparing the file");
        }
        if (!response.ok) throw await apiError(response);
        return Buffer.from(
          await readResponseWithin(response, {
            maxBytes,
            tooLargeMessage: "File is larger than the upload limit",
            signal,
          }),
        );
      },
      {
        attempts: CONTENT_ATTEMPTS,
        delayMs: this.config.contentRetryMs ?? CONTENT_RETRY_MS,
        retryable: (error) => error instanceof ContentNotReady,
        signal,
      },
    );
  }

  private async send(path: string, body: unknown, key?: string): Promise<string> {
    const response = await this.call(`${LINE_API}${path}`, body, key);
    // 409: a request with this retry key was already accepted, so the message is on its way.
    if (!response.ok && !(key && response.status === 409)) throw await apiError(response);
    const parsed = await readJson(response);
    const sent = Array.isArray(parsed.sentMessages) ? parsed.sentMessages[0] : undefined;
    const id = (sent as { id?: unknown } | undefined)?.id;
    return String(id ?? response.headers.get("x-line-accepted-request-id") ?? "");
  }

  private call(url: string, body: unknown, key?: string): Promise<Response> {
    return (this.config.fetch ?? fetch)(url, {
      method: "POST",
      headers: {
        ...this.headers(),
        "content-type": "application/json",
        ...(key ? { "x-line-retry-key": key } : {}),
      },
      body: JSON.stringify(body),
      signal: deadlineSignal(MESSAGING_SEND_TIMEOUT_MS),
    });
  }

  private async getJson(path: string, signal: AbortSignal) {
    const response = await (this.config.fetch ?? fetch)(`${LINE_API}${path}`, {
      headers: this.headers(),
      signal,
    });
    if (!response.ok) throw await apiError(response);
    return readJson(response);
  }

  private headers() {
    return { authorization: `Bearer ${this.config.accessToken}` };
  }
}

function textMessage(text: string) {
  return { type: "text", text };
}

function readJson(response: Response): Promise<Record<string, unknown>> {
  return readJsonObjectWithin<Record<string, unknown>>(response, {
    maxBytes: JSON_MAX_BYTES,
    tooLargeMessage: "LINE response is too large",
  });
}

async function apiError(response: Response): Promise<LineApiError> {
  const body = await readJson(response).catch(() => ({}) as Record<string, unknown>);
  const message =
    typeof body.message === "string" ? body.message : `LINE API error (${response.status})`;
  const waitMs = parseRetryAfter(response.headers.get("retry-after"));
  return new LineApiError(
    message,
    response.status,
    waitMs && waitMs > 0 ? Math.ceil(waitMs / 1000) : undefined,
  );
}
