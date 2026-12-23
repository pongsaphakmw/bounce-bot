import type { WebPushMessage } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { chatAlertRoute } from "../pages/shell/use-shell-navigation.js";
import type { PushPageMessage, PushScope } from "./push.js";
import { installPush, pushedChatPath } from "./push.js";

const ORIGIN = "https://app.example.com";
const question: WebPushMessage = {
  kind: "help",
  title: "Scout needs an answer",
  body: "Which flight?",
  spaceId: "space-1",
  botId: "bot-1",
  threadId: "thread-1",
  messageId: "message-1",
  badge: 2,
};

/** An open page: `answers` holds the questions it says yes to, and it is asleep without any. */
function page(answers: Array<PushPageMessage["type"]>, inUse = false) {
  const received: PushPageMessage[] = [];
  return {
    received,
    focused: inUse,
    visibilityState: inUse ? ("visible" as const) : ("hidden" as const),
    focus: vi.fn(async () => undefined),
    postMessage(message: PushPageMessage, [port]: Transferable[] = []) {
      received.push(message);
      if (answers.includes(message.type)) (port as MessagePort).postMessage(true);
    },
  };
}

function setup(pages: Array<ReturnType<typeof page>> = [], pushService = "push.example.net") {
  const listeners = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn(async (_title: string, _options: NotificationOptions) => {});
  const setAppBadge = vi.fn(async (_count: number) => {});
  const openWindow = vi.fn(async (_url: string) => null);
  const scope: PushScope = {
    location: { origin: ORIGIN },
    navigator: { setAppBadge },
    clients: { matchAll: async () => pages, openWindow },
    registration: {
      showNotification,
      pushManager: {
        getSubscription: async () => ({ endpoint: `https://${pushService}/browser` }),
      },
    },
    addEventListener: (type: string, listener: (event: never) => void) => {
      listeners.set(type, listener as (event: unknown) => void);
    },
  };
  installPush(scope);
  async function dispatch(type: string, event: object) {
    const pending: Promise<unknown>[] = [];
    listeners.get(type)!({ ...event, waitUntil: (work: Promise<unknown>) => pending.push(work) });
    await Promise.all(pending);
  }
  const close = vi.fn();
  return {
    showNotification,
    setAppBadge,
    openWindow,
    close,
    push: (data: WebPushMessage) => dispatch("push", { data: { json: () => data } }),
    tap: (data: WebPushMessage) => dispatch("notificationclick", { notification: { data, close } }),
  };
}

describe("a push to the web app", () => {
  it("shows with no page open, and counts on the app icon", async () => {
    const worker = setup();
    await worker.push(question);
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith(
      "Scout needs an answer",
      expect.objectContaining({ body: "Which flight?", tag: "thread-1:help", data: question }),
    );
    expect(worker.setAppBadge).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("stays quiet only while the person is looking at that chat", async () => {
    const reading = setup([page(["rakazo:shows-chat"], true)]);
    await reading.push(question);
    expect(reading.showNotification).not.toHaveBeenCalled();
    expect(reading.setAppBadge).not.toHaveBeenCalled();

    // Another chat is open there, or that window is behind something else.
    const elsewhere = setup([page([], true), page(["rakazo:shows-chat"])]);
    await elsewhere.push(question);
    expect(elsewhere.showNotification).toHaveBeenCalledOnce();
  });

  it("always shows where Apple delivers it, which ends silent subscriptions", async () => {
    const worker = setup([page(["rakazo:shows-chat"], true)], "web.push.apple.com");
    await worker.push(question);
    expect(worker.showNotification).toHaveBeenCalledOnce();
  });
});

describe("tapping a notification", () => {
  it("brings the open app forward on the right chat", async () => {
    const asleep = page([]);
    const open = page(["rakazo:opens-chats"]);
    const worker = setup([asleep, open]);
    await worker.tap(question);
    expect(worker.close).toHaveBeenCalledOnce();
    expect(open.focus).toHaveBeenCalledOnce();
    expect(open.received.at(-1)).toEqual({ type: "rakazo:open-chat", chat: question });
    expect(asleep.focus).not.toHaveBeenCalled();
    expect(worker.openWindow).not.toHaveBeenCalled();
  });

  it("opens the app at the message when no page answers", async () => {
    const worker = setup([page([])]);
    await worker.tap(question);
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/app/bot-1?m=message-1`);
  });

  it("stays on this app whatever the ids hold", async () => {
    const worker = setup();
    await worker.tap({ ...question, botId: "//evil.example/", messageId: undefined });
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/app/%2F%2Fevil.example%2F`,
    );
  });

  it.each<Partial<WebPushMessage>>([
    {},
    { messageId: undefined },
    { groupId: "group-1" },
    { externalConversationId: "conversation-1", messageId: undefined },
  ])("goes where the open app would go (%o)", (chat) => {
    expect(pushedChatPath({ ...question, ...chat })).toBe(chatAlertRoute({ ...question, ...chat }));
  });
});
