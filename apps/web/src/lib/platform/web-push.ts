import { createSerialQueue, retry, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { SKIP_WAITING } from "../../pwa/service-worker";
import { createStoredPreference } from "../preferences/stored-preference";
import type { RpcClient } from "../query/rpc";
import { requestBrowserNotificationPermission } from "./browser-notifications";
import { desktopBridge } from "./desktop";

type NotificationRpc = Pick<RpcClient, "notifications">;

const WORKER_READY_MS = 10_000;
// The worker's file is built apart from the app, so only its type can be imported.
const skipWaiting: typeof SKIP_WAITING = "rakazo:skip-waiting";

/** Who turned on notifications while closed in this browser. They stay on for that account alone. */
export const webPushOwner = createStoredPreference<string | null>({
  key: "rakazo:web-push",
  parse: (raw) => raw || null,
  serialize: (owner) => owner,
});

/** Changes to this browser's one subscription, a tab's never overlapping each other. */
const inTurn = createSerialQueue(WORKER_READY_MS + 5_000);
/** This page could not renew the subscription, so it shows the alerts itself while open. */
let unavailable = false;

/**
 * `home-screen` is an iPhone or iPad browser tab, where only an app on the Home Screen can get
 * notifications. The desktop app has its own, and a development server has no service worker.
 */
export function webPushSupport(
  production: boolean = import.meta.env.PROD,
): "ready" | "home-screen" | "none" {
  if (!production || desktopBridge() || typeof navigator === "undefined") return "none";
  if ("PushManager" in window && "Notification" in window && "serviceWorker" in navigator)
    return "ready";
  return (navigator as { standalone?: boolean }).standalone === false ? "home-screen" : "none";
}

/** Whether this account's alerts come here as pushes, so an open page must not show them too. */
export function webPushOn(userId: string | null | undefined): boolean {
  return (
    Boolean(userId) &&
    webPushOwner.get() === userId &&
    !unavailable &&
    webPushSupport() === "ready" &&
    Notification.permission === "granted"
  );
}

/** Call it from the press itself: a browser refuses to ask for permission later. */
export async function turnOnWebPush(rpc: NotificationRpc, userId: string): Promise<void> {
  const permission = await requestBrowserNotificationPermission();
  if (permission !== "granted") return;
  await inTurn(() => subscribe(rpc));
  unavailable = false;
  webPushOwner.set(userId);
}

export async function turnOffWebPush(rpc: NotificationRpc): Promise<void> {
  // Either is enough to end the pushes.
  await Promise.any([inTurn(unsubscribe), rpc.notifications.unregisterPush()]);
  webPushOwner.set(null);
}

/**
 * Renews this account's subscription as its app opens: the browser may have dropped it, or the
 * server's key may have changed. Anyone else's, left behind without a sign-out, is ended.
 */
export async function syncWebPush(
  rpc: NotificationRpc,
  userId: string,
  signal: AbortSignal,
): Promise<void> {
  if (webPushSupport() !== "ready") return;
  await inTurn(async () => {
    if (signal.aborted) return;
    if (webPushOwner.get() !== userId || Notification.permission !== "granted") {
      await unsubscribe();
      return;
    }
    try {
      await retry(() => subscribe(rpc), { attempts: 3, signal });
      unavailable = false;
    } catch (error) {
      unavailable = true;
      throw error;
    }
  });
}

/** Ends this browser's pushes and takes down what they showed, before someone else uses it. */
export async function endWebPush(): Promise<void> {
  if (webPushSupport() === "ready") await bestEffort("end browser push", inTurn(unsubscribe));
}

async function subscribe(rpc: NotificationRpc): Promise<void> {
  const { pushManager } = await pushWorker();
  const { publicKey } = await rpc.notifications.webPushKey();
  const saved = await pushManager.getSubscription();
  const current = saved && subscribedKey(saved) === publicKey ? saved : null;
  if (saved && !current) await saved.unsubscribe();
  const subscription =
    current ??
    (await pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: publicKey,
    }));
  const { endpoint, keys } = subscription.toJSON();
  await rpc.notifications.registerWebPush({
    endpoint: endpoint ?? "",
    p256dh: keys?.p256dh ?? "",
    auth: keys?.auth ?? "",
    publicKey,
  });
}

/** The server key a subscription was made with, as the base64url the server names it by. */
function subscribedKey({ options }: PushSubscription): string {
  const key = new Uint8Array(options.applicationServerKey ?? new ArrayBuffer(0));
  return btoa(String.fromCharCode(...key))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function unsubscribe(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!registration || !subscription) return;
  await subscription.unsubscribe();
  for (const notification of await registration.getNotifications()) notification.close();
  await navigator.setAppBadge?.(0);
}

async function pushWorker(): Promise<ServiceWorkerRegistration> {
  const { serviceWorker } = navigator;
  const registration =
    (await serviceWorker.getRegistration()) ?? (await serviceWorker.register("/sw.js"));
  // A worker from an earlier version may not know pushes. Its open pages keep their files.
  registration.waiting?.postMessage(skipWaiting);
  return withAbort(serviceWorker.ready, AbortSignal.timeout(WORKER_READY_MS));
}
