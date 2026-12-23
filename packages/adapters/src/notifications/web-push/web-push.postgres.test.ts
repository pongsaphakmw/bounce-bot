import { randomUUID } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { credentialDigest } from "../../secrets/credential-digest.js";
import { createPushDelivery } from "../../server/server-foundation.js";
import { ExpoPushProvider } from "../expo-push.js";
import { PrismaPushTokenStore } from "../push-token-store.js";
import { WebPushProvider } from "./web-push.js";
import { createWebPushKeyPair } from "./web-push-crypto.js";
import { WebPushKeys } from "./web-push-keys.js";

const ENCRYPTION_KEY = "offline-web-push-encryption-key";
const suite = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

suite("browser push in the database", () => {
  let a: ReturnType<typeof createDb>;
  let b: ReturnType<typeof createDb>;
  let api: PrismaPushTokenStore;
  let worker: PrismaPushTokenStore;
  const prefix = `web-push-fixture-${randomUUID()}`;
  const user = (id: string) => `${prefix}-${id}`;
  const session = (id: string) => `${prefix}-session-${id}`;
  const inAnHour = () => new Date(Date.now() + 3600_000);
  const subscription = (name: string) => ({
    endpoint: `https://push.example.net/${prefix}/${name}`,
    p256dh: createWebPushKeyPair().publicKey,
    auth: Buffer.alloc(16, 7).toString("base64url"),
  });
  const targets = async (id: string) =>
    (await worker.webTargets(user(id))).map((row) => row.endpoint.split("/").at(-1)).sort();

  beforeAll(async () => {
    a = createDb(process.env.DATABASE_URL!);
    b = createDb(process.env.DATABASE_URL!);
    api = new PrismaPushTokenStore(a.prisma, ENCRYPTION_KEY);
    worker = new PrismaPushTokenStore(b.prisma, ENCRYPTION_KEY);
    await runAsSystem("seed browser push fixtures", async () => {
      for (const id of ["a", "b"])
        await a.prisma.user.create({
          data: { id: user(id), name: "Fixture", email: `${user(id)}@example.invalid` },
        });
    });
  });
  beforeEach(async () => {
    await runAsSystem("reset browser push fixtures", async () => {
      await a.prisma.webPushSubscription.deleteMany({ where: { userId: { startsWith: prefix } } });
      await a.prisma.session.deleteMany({ where: { userId: { startsWith: prefix } } });
      for (const [id, owner] of [
        ["a", "a"],
        ["a2", "a"],
        ["b", "b"],
      ] as const)
        await a.prisma.session.create({
          data: {
            id: session(id),
            token: session(id),
            userId: user(owner),
            expiresAt: inAnHour(),
          },
        });
    });
  });
  afterAll(async () => {
    if (!a) return;
    await runAsSystem("remove browser push fixtures", () =>
      a.prisma.user.deleteMany({ where: { id: { startsWith: prefix } } }),
    );
    await Promise.all([a.pool.end(), b.pool.end()]);
  });

  it("makes one key pair however many processes start together, and a new one once it cannot be read", async () => {
    const settings = () =>
      runAsSystem("read the fixture key pair", () =>
        a.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
      );
    const before = await settings();
    await runAsSystem("forget the fixture key pair", () =>
      a.prisma.deploymentSettings.updateMany({
        data: { webPushPublicKey: null, webPushPrivateKeyCipher: null },
      }),
    );
    try {
      const processes = [a, b, a, b].map(({ prisma }) => new WebPushKeys(prisma, ENCRYPTION_KEY));
      const pairs = await Promise.all(processes.map((keys) => keys.current()));
      expect(new Set(pairs.map((pair) => pair.publicKey)).size).toBe(1);
      const saved = await settings();
      expect(saved?.webPushPublicKey).toBe(pairs[0]!.publicKey);
      expect(saved?.webPushPrivateKeyCipher).toMatch(/^v2:/);

      const moved = await new WebPushKeys(b.prisma, "another-encryption-key-entirely").current();
      expect(moved.publicKey).not.toBe(pairs[0]!.publicKey);
      expect((await settings())?.webPushPublicKey).toBe(moved.publicKey);
    } finally {
      const { webPushPublicKey = null, webPushPrivateKeyCipher = null } = before ?? {};
      await runAsSystem("restore the key pair", () =>
        a.prisma.deploymentSettings.updateMany({
          data: { webPushPublicKey, webPushPrivateKeyCipher },
        }),
      );
    }
  });

  it("keeps a browser for its owner's live session only, sealed and out of a tenant's reach", async () => {
    const browser = subscription("browser");
    await expect(api.saveWeb(user("a"), browser, "key", session("b"))).resolves.toBe(false);
    await expect(api.saveWeb(user("a"), browser, "key", session("a"))).resolves.toBe(true);
    expect(await worker.webTargets(user("a"))).toMatchObject([{ ...browser, publicKey: "key" }]);
    const row = await runAsSystem("inspect the fixture ciphertext", () =>
      a.prisma.webPushSubscription.findUniqueOrThrow({
        where: { id: credentialDigest(browser.endpoint) },
      }),
    );
    expect(row.ciphertext).toMatch(/^v2:/);
    await runAsTenant({ userId: user("a"), spaceId: "unused" }, async () => {
      expect(await a.prisma.webPushSubscription.findMany()).toEqual([]);
    });
    await runAsSystem("expire the fixture session", () =>
      a.prisma.session.update({ where: { id: session("a") }, data: { expiresAt: new Date(0) } }),
    );
    expect(await worker.hasWebTarget(user("a"))).toBe(false);
  });

  it("hands a browser to whoever signs in there next", async () => {
    await api.saveWeb(user("a"), subscription("shared"), "key", session("a"));
    await worker.saveWeb(user("b"), subscription("shared"), "key", session("b"));
    expect(await targets("a")).toEqual([]);
    expect(await targets("b")).toEqual(["shared"]);
  });

  it("follows a session: replaced with it, kept through a password change, gone at sign-out", async () => {
    await api.saveWeb(user("a"), subscription("laptop"), "key", session("a"));
    await api.saveWeb(user("a"), subscription("laptop-renewed"), "key", session("a"));
    expect(await targets("a")).toEqual(["laptop-renewed"]);
    await api.endSession(user("a"), session("a"), session("a2"));
    expect(await targets("a")).toEqual(["laptop-renewed"]);
    await api.endSession(user("a"), session("a2"));
    expect(await targets("a")).toEqual([]);

    await api.saveWeb(user("a"), subscription("phone"), "key", session("a"));
    await api.remove(user("a"), credentialDigest("an-expo-token"));
    expect(await targets("a")).toEqual(["phone"]);
    await api.remove(user("a"));
    expect(await targets("a")).toEqual([]);
  });

  it("keeps an account's ten newest browsers", async () => {
    await runAsSystem("seed many sign-ins", async () => {
      for (let index = 0; index < 11; index += 1)
        await a.prisma.session.create({
          data: {
            id: session(`many-${index}`),
            token: session(`many-${index}`),
            userId: user("a"),
            expiresAt: inAnHour(),
          },
        });
    });
    for (let index = 0; index < 11; index += 1)
      await api.saveWeb(user("a"), subscription(`${index}`), "key", session(`many-${index}`));
    const kept = await targets("a");
    expect(kept).toHaveLength(10);
    expect(kept).not.toContain("0");
  });

  it("is reached by the pushes the API and the worker build", async () => {
    const { pushTokens, notifications } = await createPushDelivery({
      prisma: a.prisma,
      jobs: { enqueue: async () => undefined } as unknown as JobPublisher,
      encryptionKey: ENCRYPTION_KEY,
      expoAccessToken: undefined,
      apnsVoip: undefined,
      webOrigin: "https://app.example.com",
    });
    const push = notifications as ExpoPushProvider;
    expect(await push.hasPushRecipient(user("a"))).toBe(false);
    await pushTokens.saveWeb(user("a"), subscription("laptop"), "key", session("a"));
    expect(await push.hasPushRecipient(user("a"))).toBe(true);
  });

  it("stops at a browser its push service says is gone, and leaves one that registered again", async () => {
    const keys = new WebPushKeys(a.prisma, ENCRYPTION_KEY);
    const current = await keys.current();
    const status = { next: 410 };
    const web = new WebPushProvider(keys, {
      egress: {
        fetch: (async () => new Response(null, { status: status.next })) as typeof fetch,
        resolveHostname: async () => [{ address: "93.184.215.14", family: 4 }],
      },
    });
    const push = new ExpoPushProvider(worker, { web });
    const send = () =>
      push.deliver(
        { kind: "help", title: "Scout", body: "Which?", botId: "bot", threadId: "thread" },
        {
          operationId: "n",
          traceId: "n",
          spaceId: "space",
          userId: user("a"),
          signal: new AbortController().signal,
        },
      );
    await api.saveWeb(user("a"), subscription("laptop"), current.publicKey, session("a"));
    const [refused] = await worker.webTargets(user("a"));
    await expect(send()).resolves.toBe("undeliverable");
    expect(await targets("a")).toEqual([]);

    await api.saveWeb(user("a"), subscription("laptop"), current.publicKey, session("a"));
    await worker.removeWeb(user("a"), refused!);
    status.next = 201;
    await expect(send()).resolves.toBe("delivered");
  });
});
