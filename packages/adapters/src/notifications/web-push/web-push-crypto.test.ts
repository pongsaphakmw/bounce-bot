import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createWebPushKeyPair,
  encryptWebPush,
  usableWebPushKeys,
  webPushAuthorization,
} from "./web-push-crypto.js";

const bytes = (value: string) => Buffer.from(value, "base64url");

// RFC 8291, section 5 and appendix A: https://www.rfc-editor.org/rfc/rfc8291
const browser = {
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

describe("web push encryption", () => {
  it("matches the message RFC 8291 publishes", () => {
    const body = encryptWebPush("When I grow up, I want to be a watermelon", browser, {
      salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"),
      privateKey: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    });
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("refuses more text than one record holds", () => {
    expect(encryptWebPush("x".repeat(3993), browser)).toHaveLength(4096);
    expect(() => encryptWebPush("x".repeat(3994), browser)).toThrow(RangeError);
  });

  it("knows keys nothing can be encrypted to", () => {
    expect(usableWebPushKeys(browser)).toBe(true);
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
    expect(usableWebPushKeys({ ...browser, p256dh: offCurve })).toBe(false);
    expect(usableWebPushKeys({ ...browser, auth: "c2hvcnQ" })).toBe(false);
  });
});

it("signs for one push service with the key the browser subscribed with", () => {
  const keys = createWebPushKeyPair();
  const expiresAt = Date.parse("2027-03-08T12:00:00Z");
  const header = webPushAuthorization(keys, {
    audience: "https://push.example.net",
    contact: "https://bots.example.com",
    expiresAt,
  });
  const [, head, claims, signature, key] =
    /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)!;
  expect(key).toBe(keys.publicKey);
  expect(JSON.parse(bytes(claims!).toString())).toEqual({
    aud: "https://push.example.net",
    exp: expiresAt / 1000,
    sub: "https://bots.example.com",
  });
  const point = bytes(keys.publicKey);
  expect(point).toHaveLength(65);
  const publicKey = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  expect(
    verify(
      "sha256",
      Buffer.from(`${head}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      bytes(signature!),
    ),
  ).toBe(true);
});
