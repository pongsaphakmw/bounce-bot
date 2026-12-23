// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcClient } from "../query/rpc";
import {
  endWebPush,
  syncWebPush,
  turnOffWebPush,
  turnOnWebPush,
  webPushOn,
  webPushOwner,
  webPushSupport,
} from "./web-push";

const KEY = Buffer.alloc(65, 0xfb).toString("base64url");
const NEW_KEY = Buffer.alloc(65, 0xfe).toString("base64url");

class FakeSubscription {
  readonly options: { applicationServerKey: ArrayBuffer };
  constructor(
    key: string,
    readonly endpoint: string,
  ) {
    this.options = { applicationServerKey: new Uint8Array(Buffer.from(key, "base64url")).buffer };
  }
  unsubscribe = vi.fn(async () => {
    if (browser.subscription === this) browser.subscription = null;
    return true;
  });
  toJSON() {
    return { endpoint: this.endpoint, keys: { p256dh: "browser-key", auth: "browser-secret" } };
  }
}

const browser = {
  subscription: null as FakeSubscription | null,
  made: 0,
  notifications: [] as Array<{ close: () => void }>,
};
const waiting = { postMessage: vi.fn() };
const registration = {
  waiting: null as typeof waiting | null,
  pushManager: {
    getSubscription: async () => browser.subscription,
    subscribe: vi.fn(async ({ applicationServerKey }: { applicationServerKey: string }) => {
      browser.made += 1;
      browser.subscription = new FakeSubscription(
        applicationServerKey,
        `https://push.example.net/${browser.made}`,
      );
      return browser.subscription;
    }),
  },
  getNotifications: async () => browser.notifications,
};
const FakeNotification = {
  permission: "granted" as NotificationPermission,
  requestPermission: vi.fn(async () => FakeNotification.permission),
};

let serverKey = KEY;
const registerWebPush = vi.fn(async (_input: { endpoint: string; publicKey: string }) => ({
  ok: true as const,
}));
const unregisterPush = vi.fn(async () => ({ ok: true as const }));
const rpc = {
  notifications: {
    webPushKey: async () => ({ publicKey: serverKey }),
    registerWebPush,
    unregisterPush,
  },
} as unknown as Pick<RpcClient, "notifications">;
const signal = new AbortController().signal;

beforeEach(() => {
  vi.stubEnv("PROD", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", FakeNotification);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      getRegistration: async () => registration,
      ready: Promise.resolve(registration),
    },
  });
  FakeNotification.permission = "granted";
  serverKey = KEY;
  browser.subscription = null;
  browser.notifications = [];
  registration.waiting = null;
  webPushOwner.set(null);
  vi.clearAllMocks();
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "serviceWorker");
  Reflect.deleteProperty(navigator, "standalone");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("turning notifications on in a browser", () => {
  it("asks within the press, wakes the worker that knows pushes, and registers the browser", async () => {
    FakeNotification.permission = "default";
    FakeNotification.requestPermission.mockImplementationOnce(async () => {
      FakeNotification.permission = "granted";
      return "granted";
    });
    registration.waiting = waiting;
    const on = turnOnWebPush(rpc, "user-1");
    expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
    await on;
    expect(waiting.postMessage).toHaveBeenCalledWith("rakazo:skip-waiting");
    expect(registration.pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: KEY,
    });
    expect(registerWebPush).toHaveBeenCalledWith({
      endpoint: browser.subscription?.endpoint,
      p256dh: "browser-key",
      auth: "browser-secret",
      publicKey: KEY,
    });
    expect(webPushOn("user-1")).toBe(true);
    expect(webPushOn("user-2")).toBe(false);
  });

  it("stays off when the person or the server says no", async () => {
    FakeNotification.permission = "denied";
    await turnOnWebPush(rpc, "user-1");
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    FakeNotification.permission = "granted";
    registerWebPush.mockRejectedValueOnce(new Error("refused"));
    await expect(turnOnWebPush(rpc, "user-1")).rejects.toThrow("refused");
    expect(webPushOn("user-1")).toBe(false);
  });

  it("goes off even when the server cannot be told", async () => {
    await turnOnWebPush(rpc, "user-1");
    unregisterPush.mockRejectedValueOnce(new Error("offline"));
    await turnOffWebPush(rpc);
    expect(browser.subscription).toBeNull();
    expect(webPushOn("user-1")).toBe(false);
  });
});

describe("opening the app", () => {
  it("ends what someone else left on in this browser", async () => {
    await turnOnWebPush(rpc, "user-1");
    const theirs = { close: vi.fn() };
    browser.notifications = [theirs];
    registerWebPush.mockClear();
    await syncWebPush(rpc, "user-2", signal);
    expect(browser.subscription).toBeNull();
    expect(theirs.close).toHaveBeenCalledOnce();
    expect(registerWebPush).not.toHaveBeenCalled();
  });

  it("keeps its subscription, and makes a new one once the server's key has changed", async () => {
    await turnOnWebPush(rpc, "user-1");
    const first = browser.subscription!;
    await syncWebPush(rpc, "user-1", signal);
    expect(browser.subscription).toBe(first);
    serverKey = NEW_KEY;
    await syncWebPush(rpc, "user-1", signal);
    expect(first.unsubscribe).toHaveBeenCalledOnce();
    expect(browser.subscription).not.toBe(first);
    expect(registerWebPush).toHaveBeenLastCalledWith(
      expect.objectContaining({ endpoint: browser.subscription?.endpoint, publicKey: NEW_KEY }),
    );
  });

  it("leaves alerts to the page while the server will not take the browser", async () => {
    await turnOnWebPush(rpc, "user-1");
    registerWebPush.mockRejectedValueOnce(Object.assign(new Error("refused"), { status: 400 }));
    await expect(syncWebPush(rpc, "user-1", signal)).rejects.toThrow("refused");
    expect(webPushOn("user-1")).toBe(false);
    await syncWebPush(rpc, "user-1", signal);
    expect(webPushOn("user-1")).toBe(true);
  });
});

it("ends the pushes at sign-out, and the same person finds them on again", async () => {
  await turnOnWebPush(rpc, "user-1");
  await endWebPush();
  expect(browser.subscription).toBeNull();
  await syncWebPush(rpc, "user-1", signal);
  expect(browser.subscription).not.toBeNull();
});

describe("where notifications work", () => {
  it("sends an iPhone tab to the Home Screen, and offers nothing elsewhere", () => {
    expect(webPushSupport(true)).toBe("ready");
    expect(webPushSupport(false)).toBe("none");
    vi.unstubAllGlobals();
    expect(webPushSupport(true)).toBe("none");
    Object.defineProperty(navigator, "standalone", { configurable: true, value: false });
    expect(webPushSupport(true)).toBe("home-screen");
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    expect(webPushSupport(true)).toBe("none");
  });

  it("leaves the desktop app to its own notifications", () => {
    vi.stubGlobal("rakazoDesktop", {});
    expect(webPushSupport(true)).toBe("none");
  });
});
