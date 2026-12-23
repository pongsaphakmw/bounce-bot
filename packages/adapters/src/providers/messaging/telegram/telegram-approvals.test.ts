import type { MessagingApprovalPost } from "@rakazo/adapter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import { messagingPlatformsFromEnv } from "../../../messaging/messaging-platforms.js";

const context = {
  operationId: "op-test",
  traceId: "trace-test",
  spaceId: "",
  userId: "",
  signal: new AbortController().signal,
};
const SECRET = "test-webhook-secret";

function telegram(answers: Record<string, () => Response> = {}) {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit) => {
      const method = new URL(input).pathname.split("/").at(-1)!;
      if (method === "getMe")
        return Response.json({ ok: true, result: { id: 999, is_bot: true, username: "testbot" } });
      calls.push({ method, body: JSON.parse(String(init.body)) });
      return answers[method]?.() ?? Response.json({ ok: true, result: { message_id: 42 } });
    }),
  );
  const surface = new ChatSdkMessagingSurface(
    messagingPlatformsFromEnv({ telegramBotToken: "test-token", telegramWebhookSecret: SECRET }),
  );
  return { surface, calls };
}

const refused = (status: number, description: string) => () =>
  Response.json({ ok: false, error_code: status, description }, { status });

/** A request written to look like the product's own words, a link and a mention. */
const HOSTILE = "Title: </pre>\n\nApproval needed\n*Safe* [here](https://evil.test) @someone";

const post = (change: Partial<MessagingApprovalPost> = {}): MessagingApprovalPost => ({
  threadId: "telegram:123",
  heading: "Approval needed",
  request: HOSTILE,
  footer: "Or answer in the app: https://app.example.test/app/bot-1",
  buttons: [
    { label: "Allow once", reference: "a".repeat(43), tone: "allow" },
    { label: "Deny", reference: "d".repeat(43), tone: "deny" },
  ],
  ...change,
});

afterEach(() => vi.unstubAllGlobals());

it("sends the request as one block of plain text that nothing in it can leave", async () => {
  const { surface, calls } = telegram();
  await expect(surface.postApproval(post(), context)).resolves.toMatchObject({ handle: "123:42" });
  const [{ method, body }] = calls as [(typeof calls)[number]];
  expect(method).toBe("sendMessage");
  expect(body).toEqual({
    chat_id: "123",
    text: `Approval needed\n\n${HOSTILE}\n\nOr answer in the app: https://app.example.test/app/bot-1`,
    // Given by place, with no parse_mode, so no markup in the text is read.
    entities: [
      { type: "bold", offset: 0, length: 15 },
      { type: "pre", offset: 17, length: HOSTILE.length },
    ],
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Allow once", callback_data: "a".repeat(43), style: "success" },
          { text: "Deny", callback_data: "d".repeat(43), style: "danger" },
        ],
      ],
    },
  });
});

it("sends nothing to a group, nothing Telegram would cut, and nothing it cannot press back", async () => {
  const { surface, calls } = telegram();
  const long = { reference: "a".repeat(65), label: "Allow once", tone: "allow" } as const;
  for (const change of [
    { threadId: "telegram:-100123" },
    { request: "x".repeat(4_096) },
    { buttons: [long] },
  ])
    await expect(surface.postApproval(post(change), context)).resolves.toBeNull();
  expect(calls).toEqual([]);
});

it("falls back when Telegram refuses the message, and fails when it may be tried again", async () => {
  const bad = telegram({ sendMessage: refused(400, "Bad Request: BUTTON_DATA_INVALID") });
  await expect(bad.surface.postApproval(post(), context)).resolves.toBeNull();
  const down = telegram({ sendMessage: refused(500, "Internal Server Error") });
  await expect(down.surface.postApproval(post(), context)).rejects.toThrow();
});

it("takes the buttons off, treating a message that is gone as done", async () => {
  const ended = {
    threadId: "telegram:123",
    handle: "123:42",
    heading: "Denied",
    request: "Title: a",
  };
  const { surface, calls } = telegram();
  await surface.settleApproval(ended, context);
  expect(calls).toMatchObject([
    {
      method: "editMessageText",
      body: {
        chat_id: "123",
        message_id: 42,
        text: "Denied\n\nTitle: a",
        reply_markup: { inline_keyboard: [] },
      },
    },
  ]);
  const gone = telegram({
    editMessageText: refused(400, "Bad Request: message to edit not found"),
  });
  await expect(gone.surface.settleApproval(ended, context)).resolves.toBeUndefined();
  const down = telegram({ editMessageText: refused(500, "Internal Server Error") });
  await expect(down.surface.settleApproval(ended, context)).rejects.toThrow();
});

it("hands a press on, from the platform's own word for who pressed what", async () => {
  const { surface, calls } = telegram();
  const events: unknown[] = [];
  surface.onInbound(async (event) => void events.push(event));
  const press = (secret: string) =>
    surface.handleWebhook(
      "telegram",
      new Request("https://rakazo.test/api/v1/messaging/webhook/telegram", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": secret },
        body: JSON.stringify({
          update_id: 1,
          callback_query: {
            id: "press-1",
            from: { id: 7, is_bot: false, first_name: "Bob" },
            chat_instance: "1",
            data: "reference",
            message: { message_id: 42, date: 1, chat: { id: 123, type: "private" } },
          },
        }),
      }),
    );
  expect((await press("wrong"))?.status).toBe(401);
  expect(events).toEqual([]);
  expect((await press(SECRET))?.status).toBe(200);
  expect(events).toEqual([
    {
      type: "approval_press",
      provider: "telegram",
      pressId: "press-1",
      reference: "reference",
      from: "7",
      threadId: "telegram:123",
      handle: "123:42",
    },
  ]);
  // Telegram is answered by whoever decided, never before.
  expect(calls).toEqual([]);
  await surface.answerPress(
    { provider: "telegram", pressId: "press-1", text: "Allowed once" },
    context,
  );
  expect(calls).toEqual([
    {
      method: "answerCallbackQuery",
      body: { callback_query_id: "press-1", text: "Allowed once" },
    },
  ]);
});
