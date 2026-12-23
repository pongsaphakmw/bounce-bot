import type { ECDH } from "node:crypto";
import { createDecipheriv, createECDH, createPrivateKey, hkdfSync } from "node:crypto";
import type { NotificationMessage } from "@rakazo/adapter-kit";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpoPushProvider } from "../expo-push.js";
import { MemoryPushTokenStore } from "../push-token-store.test-support.js";
import { assertWebPushSubscription, WebPushProvider } from "./web-push.js";
import { createWebPushKeyPair } from "./web-push-crypto.js";

const context = {
  operationId: "n",
  traceId: "n",
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
};
const question: NotificationMessage = {
  kind: "help",
  title: "Scout needs an answer",
  body: "Which flight?",
  botId: "bot-1",
  threadId: "thread-1",
  messageId: "message-1",
  badge: 3,
  sender: { botId: "bot-1", name: "Scout", avatar: "picture" },
};
const publicAddress = async () => [{ address: "93.184.215.14", family: 4 as const }];
const auth = Buffer.alloc(16, 7);

function newBrowser(name: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    ecdh,
    subscription: {
      endpoint: `https://push.example.net/${name}`,
      p256dh: ecdh.getPublicKey("base64url"),
      auth: auth.toString("base64url"),
    },
  };
}

/** What the browser does with a push body. */
function decrypt(ecdh: ECDH, body: Uint8Array) {
  const data = Buffer.from(body);
  const salt = data.subarray(0, 16);
  const senderKey = data.subarray(21, 86);
  const derive = (key: Uint8Array, using: Uint8Array, info: Uint8Array, bytes: number) =>
    Buffer.from(hkdfSync("sha256", key, using, info, bytes));
  const secret = derive(
    ecdh.computeSecret(senderKey),
    auth,
    Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), senderKey]),
    32,
  );
  const key = derive(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = derive(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(data.subarray(-16));
  const text = Buffer.concat([decipher.update(data.subarray(86, -16)), decipher.final()]);
  expect(text.at(-1)).toBe(2);
  return JSON.parse(text.subarray(0, -1).toString());
}

async function setup(options: { status?: number | number[]; address?: string } = {}) {
  const pair = createWebPushKeyPair();
  const keys = { publicKey: pair.publicKey, privateKey: createPrivateKey(pair.privateKey) };
  const statuses = [options.status ?? 201].flat();
  const requests: Array<{ url: string; headers: Headers; body: Uint8Array }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, headers: new Headers(init.headers), body: init.body as Uint8Array });
    return new Response(null, { status: statuses.length > 1 ? statuses.shift()! : statuses[0]! });
  });
  const tokens = new MemoryPushTokenStore();
  const browser = newBrowser("browser-secret");
  await tokens.saveWeb("user-1", browser.subscription, pair.publicKey);
  const web = new WebPushProvider(
    { current: async () => keys },
    {
      webOrigin: "https://bots.example.com",
      retryDelaysMs: [0],
      egress: {
        fetch: fetch as unknown as typeof globalThis.fetch,
        resolveHostname: options.address
          ? async () => [{ address: options.address!, family: 4 as const }]
          : publicAddress,
      },
    },
  );
  return { tokens, web, push: new ExpoPushProvider(tokens, { web }), fetch, requests, browser };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
});

describe("pushes to browsers", () => {
  it("sends one sealed push with the phone's text and only ids beside it", async () => {
    const { push, requests, browser } = await setup();
    await expect(push.hasPushRecipient("user-1", "space-1")).resolves.toBe(true);
    await expect(push.deliver({ ...question, body: "x".repeat(500) }, context)).resolves.toBe(
      "delivered",
    );
    expect(requests).toHaveLength(1);
    const [{ url, headers, body }] = requests as [(typeof requests)[number]];
    expect(url).toBe("https://push.example.net/browser-secret");
    expect(Object.fromEntries(headers)).toMatchObject({
      "content-encoding": "aes128gcm",
      ttl: "86400",
      urgency: "high",
      topic: expect.stringMatching(/^[\w-]{32}$/),
      authorization: expect.stringMatching(/^vapid t=.+, k=.+$/),
    });
    expect(Buffer.from(body).includes("Scout")).toBe(false);
    expect(decrypt(browser.ecdh, body)).toEqual({
      kind: "help",
      title: "Scout needs an answer",
      body: `${"x".repeat(179)}…`,
      botId: "bot-1",
      threadId: "thread-1",
      messageId: "message-1",
      spaceId: "space-1",
      badge: 3,
    });
  });

  it("asks once for phones and browsers whether the reply was read, and then pushes to neither", async () => {
    const { push, tokens, requests } = await setup();
    await tokens.save("user-1", "ExponentPushToken[test]");
    const phone = vi.fn();
    vi.stubGlobal("fetch", phone);
    const skipPhonePush = vi.fn(async () => true);
    await expect(
      push.deliver({ ...question, kind: "completion", skipPhonePush }, context),
    ).resolves.toBe("undeliverable");
    expect(skipPhonePush).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
    expect(phone).not.toHaveBeenCalled();
  });

  it.each([404, 410])("forgets a browser its push service answers %i for", async (status) => {
    const { push, tokens, fetch } = await setup({ status });
    await expect(push.deliver(question, context)).resolves.toBe("undeliverable");
    expect(fetch).toHaveBeenCalledOnce();
    expect(tokens.web.size).toBe(0);
  });

  it("forgets a browser that subscribed with a key the server no longer has", async () => {
    const { push, tokens, fetch } = await setup();
    await tokens.saveWeb("user-1", newBrowser("browser-secret").subscription, "earlier-key");
    await expect(push.deliver(question, context)).resolves.toBe("undeliverable");
    expect(fetch).not.toHaveBeenCalled();
    expect(tokens.web.size).toBe(0);
  });

  it("tries again after a busy answer and keeps a browser whose service is down", async () => {
    const busy = await setup({ status: [429, 201] });
    await expect(busy.push.deliver(question, context)).resolves.toBe("delivered");
    expect(busy.fetch).toHaveBeenCalledTimes(2);

    const sink = createTestSink();
    installLogger(createLogger({ service: "test", level: "debug", sinks: [sink] }));
    const down = await setup({ status: 503 });
    await expect(down.push.deliver(question, context)).rejects.toThrow("Browser push failed.");
    expect(down.tokens.web.size).toBe(1);
    expect(sink.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(sink.events)).not.toContain("browser-secret");
  });

  it("never connects to an address that has turned private", async () => {
    const { push, tokens, fetch } = await setup({ address: "10.0.0.5" });
    await expect(push.deliver(question, context)).rejects.toThrow("Browser push failed.");
    expect(fetch).not.toHaveBeenCalled();
    expect(tokens.web.size).toBe(1);
  });

  it("signs once for a push service, not once a push", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { push, requests } = await setup();
    await push.deliver(question, context);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await push.deliver(question, context);
    vi.setSystemTime(Date.now() + 6 * 60 * 60_000);
    await push.deliver(question, context);
    const signed = requests.map(({ headers }) => headers.get("authorization"));
    expect(signed[1]).toBe(signed[0]);
    expect(signed[2]).not.toBe(signed[0]);
  });
});

describe("a browser's own subscription", () => {
  const { subscription } = newBrowser("browser");

  it("is accepted at a public HTTPS address", async () => {
    await expect(assertWebPushSubscription(subscription, publicAddress)).resolves.toBeUndefined();
  });

  it.each([
    ["a private address", "https://push.example.net/x", "192.168.1.10"],
    ["this server", "https://localhost/x", "93.184.215.14"],
    ["plain HTTP", "http://push.example.net/x", "93.184.215.14"],
    ["another port", "https://push.example.net:8443/x", "93.184.215.14"],
  ])("is refused at %s", async (_name, endpoint, address) => {
    await expect(
      assertWebPushSubscription({ ...subscription, endpoint }, async () => [
        { address, family: 4 as const },
      ]),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });
});
