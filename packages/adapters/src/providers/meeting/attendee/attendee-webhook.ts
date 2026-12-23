import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_WEBHOOK_BYTES = 128 * 1024;
const MAX_WEBHOOK_DEPTH = 32;

/** A number as it was written, since `1.0` and `1` are signed differently. */
class NumberText {
  constructor(readonly source: string) {}
}

/** The signing key from the Base64 secret the Attendee dashboard shows, or null if unusable. */
export function attendeeWebhookKey(secret: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(secret)) return null;
  const key = Buffer.from(secret, "base64");
  return key.length < 16 ? null : key;
}

/**
 * Returns the delivery's JSON when its signature holds, else null. Attendee does not sign the
 * body it sends: it signs the same JSON with keys sorted by code point at every level, no spaces
 * and non-ASCII kept as is, so the body is parsed and written again that way. Numbers come back
 * as their original text. The signature has no timestamp, so a delivery can be replayed.
 */
export function verifyAttendeeWebhook(key: Buffer, body: string, headers: Headers): unknown {
  const given = Buffer.from(headers.get("x-webhook-signature") ?? "", "base64");
  if (given.length !== 32) return null;
  if (Buffer.byteLength(body) > MAX_WEBHOOK_BYTES || tooDeep(body)) return null;
  let signed: unknown;
  let value: unknown;
  try {
    signed = JSON.parse(body, (_, item: unknown, context?: { source: string }) =>
      typeof item === "number" ? new NumberText(context!.source) : item,
    );
    value = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const expected = createHmac("sha256", key).update(canonical(signed)).digest();
  return timingSafeEqual(expected, given) ? value : null;
}

function tooDeep(body: string) {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{" || char === "[") {
      if (++depth > MAX_WEBHOOK_DEPTH) return true;
    } else if (char === "}" || char === "]") depth--;
  }
  return false;
}

function canonical(value: unknown): string {
  if (value instanceof NumberText) return value.source;
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => compareCodePoints(a, b));
    return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** UTF-8 bytes order the same way code points do; JavaScript's own order is by UTF-16 unit. */
function compareCodePoints(a: string, b: string) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
