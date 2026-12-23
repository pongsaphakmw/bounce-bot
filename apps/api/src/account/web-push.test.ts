import { createECDH } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};
const publicKey = "B".repeat(87);
const browser = createECDH("prime256v1");
// A public address needs no lookup, so nothing here reaches the network.
const input = {
  endpoint: "https://93.184.215.14/browser",
  p256dh: browser.generateKeys("base64url"),
  auth: Buffer.alloc(16, 7).toString("base64url"),
  publicKey,
};

function setup() {
  const saveWeb = vi.fn(async () => true);
  const client = createRouterClient(
    createRouter({
      prisma: { space: { findUnique: async () => null } },
      pushTokens: { saveWeb },
      webPushKeys: { current: async () => ({ publicKey }) },
    } as unknown as RouterDeps),
    { context: { actor, sessionId: "session-1" } },
  );
  return { saveWeb, notifications: client.notifications };
}

describe("registering a browser for notifications", () => {
  it("saves it for the session that asked, made with the server's key", async () => {
    const { saveWeb, notifications } = setup();
    await expect(notifications.webPushKey()).resolves.toEqual({ publicKey });
    await expect(notifications.registerWebPush(input)).resolves.toEqual({ ok: true });
    const { publicKey: _, ...subscription } = input;
    expect(saveWeb).toHaveBeenCalledWith("user-1", subscription, publicKey, "session-1");
  });

  it.each([
    ["a private address", { endpoint: "https://10.0.0.5/browser" }, "BAD_REQUEST"],
    ["this server", { endpoint: "https://localhost/browser" }, "BAD_REQUEST"],
    ["plain HTTP", { endpoint: "http://93.184.215.14/browser" }, "BAD_REQUEST"],
    ["keys nothing can be encrypted to", { p256dh: "A".repeat(87) }, "BAD_REQUEST"],
    ["a key the server no longer has", { publicKey: "C".repeat(87) }, "CONFLICT"],
  ])("refuses %s", async (_name, change, code) => {
    const { saveWeb, notifications } = setup();
    await expect(notifications.registerWebPush({ ...input, ...change })).rejects.toMatchObject({
      code,
    });
    expect(saveWeb).not.toHaveBeenCalled();
  });

  it("answers a session that has just ended as signed out", async () => {
    const { saveWeb, notifications } = setup();
    saveWeb.mockResolvedValue(false);
    await expect(notifications.registerWebPush(input)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});
