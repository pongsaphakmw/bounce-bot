import type { KeyObject } from "node:crypto";
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  ECDH,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import type { WebPushSubscription } from "@rakazo/contracts";

const CURVE = "prime256v1";
const RECORD_BYTES = 4096;
const HEADER_BYTES = 16 + 4 + 1 + 65;
const TAG_BYTES = 16;
/** The most text one push carries: a single record, less its header, tag and end mark. */
const MAX_TEXT_BYTES = RECORD_BYTES - HEADER_BYTES - TAG_BYTES - 1;

type Recipient = Pick<WebPushSubscription, "p256dh" | "auth">;

/** Whether a browser's keys can encrypt to it: a point on the curve and a 16-byte secret. */
export function usableWebPushKeys({ p256dh, auth }: Recipient): boolean {
  try {
    ECDH.convertKey(p256dh, CURVE, "base64url", "base64url", "uncompressed");
    return Buffer.from(auth, "base64url").length === 16;
  } catch {
    return false;
  }
}

/**
 * Encrypts one push so only the subscribed browser can read it (RFC 8291, `aes128gcm`): the push
 * service in between sees its size and nothing else. `fixed` is for the published test vector.
 */
export function encryptWebPush(
  text: string,
  recipient: Recipient,
  fixed?: { salt: Buffer; privateKey: Buffer },
): Buffer {
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new RangeError("Push text is too long");
  const browserKey = Buffer.from(recipient.p256dh, "base64url");
  const sender = createECDH(CURVE);
  if (fixed) sender.setPrivateKey(fixed.privateKey);
  else sender.generateKeys();
  const senderKey = sender.getPublicKey();
  const salt = fixed?.salt ?? randomBytes(16);
  const derive = (key: Uint8Array, using: Uint8Array, info: Uint8Array | string, bytes: number) =>
    Buffer.from(hkdfSync("sha256", key, using, info, bytes));
  const secret = derive(
    sender.computeSecret(browserKey),
    Buffer.from(recipient.auth, "base64url"),
    Buffer.concat([Buffer.from("WebPush: info\0"), browserKey, senderKey]),
    32,
  );
  const cipher = createCipheriv(
    "aes-128-gcm",
    derive(secret, salt, "Content-Encoding: aes128gcm\0", 16),
    derive(secret, salt, "Content-Encoding: nonce\0", 12),
  );
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(RECORD_BYTES);
  return Buffer.concat([
    salt,
    recordSize,
    Buffer.from([senderKey.length]),
    senderKey,
    cipher.update(text, "utf8"),
    // Marks the last record.
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** A server's key pair for signing pushes: the browser is given the public half to subscribe with. */
export function createWebPushKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: CURVE });
  const { x, y } = publicKey.export({ format: "jwk" });
  return {
    publicKey: Buffer.concat([
      Buffer.from([4]),
      Buffer.from(x!, "base64url"),
      Buffer.from(y!, "base64url"),
    ]).toString("base64url"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** Proves to one push service who is sending (RFC 8292). `expiresAt` is at most a day ahead. */
export function webPushAuthorization(
  keys: { publicKey: string; privateKey: string | KeyObject },
  claims: { audience: string; contact: string; expiresAt: number },
): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: claims.audience,
    exp: Math.floor(claims.expiresAt / 1000),
    sub: claims.contact,
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: typeof keys.privateKey === "string" ? createPrivateKey(keys.privateKey) : keys.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `vapid t=${unsigned}.${signature}, k=${keys.publicKey}`;
}
