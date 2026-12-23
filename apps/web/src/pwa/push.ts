import type { WebPushMessage } from "@rakazo/contracts";

/**
 * What the worker asks an open page, which answers `true` on the port or not at all, and what it
 * tells the one it brought forward. The app imports only this type: the worker is one file of its
 * own, so nothing at run time may be shared with the page's bundle.
 */
export type PushPageMessage =
  | { type: "rakazo:shows-chat"; chat: WebPushMessage }
  | { type: "rakazo:opens-chats" }
  | { type: "rakazo:open-chat"; chat: WebPushMessage };

/** A browser lets a tap open a window only for a second or so, and a sleeping page never answers. */
const ANSWER_WITHIN_MS = 400;
/** Apple ends a subscription whose pushes show nothing, whatever page is open. */
const APPLE_PUSH_HOST = /(^|\.)push\.apple\.com$/;

type PushWindow = {
  readonly focused: boolean;
  readonly visibilityState: DocumentVisibilityState;
  focus(): Promise<unknown>;
  postMessage(message: PushPageMessage, transfer?: Transferable[]): void;
};
type ExtendableEvent = { waitUntil(promise: Promise<unknown>): void };
type PushEvent = ExtendableEvent & { data: { json(): unknown } | null };
type NotificationClickEvent = ExtendableEvent & {
  notification: Pick<Notification, "data" | "close">;
};

export type PushScope = {
  location: { origin: string };
  navigator: { setAppBadge?(count: number): Promise<void> };
  clients: {
    matchAll(options: {
      type: "window";
      includeUncontrolled: true;
    }): Promise<readonly PushWindow[]>;
    openWindow(url: string): Promise<unknown>;
  };
  registration: Pick<ServiceWorkerRegistration, "showNotification"> & {
    pushManager: { getSubscription(): Promise<Pick<PushSubscription, "endpoint"> | null> };
  };
  addEventListener(type: "push", listener: (event: PushEvent) => void): void;
  addEventListener(
    type: "notificationclick",
    listener: (event: NotificationClickEvent) => void,
  ): void;
};

/** Where a notification opens with no page to ask, built from ids so it never leaves this app. */
export function pushedChatPath(chat: WebPushMessage): string {
  const id = encodeURIComponent;
  if (chat.externalConversationId && chat.spaceId)
    return `/app/c/${id(chat.externalConversationId)}?space=${id(chat.spaceId)}`;
  const path = chat.groupId ? `/app/g/${id(chat.groupId)}` : `/app/${id(chat.botId)}`;
  return chat.messageId ? `${path}?m=${id(chat.messageId)}` : path;
}

/** Shows the server's pushes as notifications, and opens the chat one is about when it is tapped. */
export function installPush(scope: PushScope): void {
  scope.addEventListener("push", (event) => {
    const chat = event.data?.json() as WebPushMessage | undefined;
    if (chat) event.waitUntil(show(chat));
  });

  scope.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil(open(event.notification.data as WebPushMessage));
  });

  async function show(chat: WebPushMessage): Promise<void> {
    if ((await showing(chat)) && !(await alwaysShows())) return;
    // Per chat and kind: a repeat replaces its copy, but a question after a reply still pops up.
    const options: NotificationOptions & { renotify: boolean } = {
      body: chat.body,
      tag: `${chat.threadId}:${chat.kind}`,
      renotify: true,
      icon: "/icon-192.png",
      data: chat,
    };
    await scope.registration.showNotification(chat.title, options);
    if (chat.badge !== undefined) await scope.navigator.setAppBadge?.(chat.badge);
  }

  /** Whether the person is looking at this very chat. */
  async function showing(chat: WebPushMessage): Promise<boolean> {
    const inFront = (await windows()).filter(
      (window) => window.focused && window.visibilityState === "visible",
    );
    const answers = await Promise.all(
      inFront.map((window) => ask(window, { type: "rakazo:shows-chat", chat })),
    );
    return answers.includes(true);
  }

  async function alwaysShows(): Promise<boolean> {
    const subscription = await scope.registration.pushManager.getSubscription();
    return Boolean(subscription && APPLE_PUSH_HOST.test(new URL(subscription.endpoint).hostname));
  }

  async function open(chat: WebPushMessage): Promise<void> {
    const pages = await windows();
    const answers = await Promise.all(
      pages.map((window) => ask(window, { type: "rakazo:opens-chats" })),
    );
    // The most recently used comes first.
    const page = pages[answers.indexOf(true)];
    if (!page) {
      await scope.clients.openWindow(new URL(pushedChatPath(chat), scope.location.origin).href);
      return;
    }
    await page.focus();
    page.postMessage({ type: "rakazo:open-chat", chat });
  }

  function windows() {
    return scope.clients.matchAll({ type: "window", includeUncontrolled: true });
  }
}

function ask(window: PushWindow, question: PushPageMessage): Promise<boolean> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const settle = (answer: boolean) => {
      clearTimeout(timer);
      port1.close();
      resolve(answer);
    };
    const timer = setTimeout(() => settle(false), ANSWER_WITHIN_MS);
    port1.onmessage = ({ data }) => settle(data === true);
    window.postMessage(question, [port2]);
  });
}
