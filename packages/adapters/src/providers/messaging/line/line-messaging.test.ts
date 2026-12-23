import { createHmac } from "node:crypto";
import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ChatSdkMessagingSurface,
  MessagingSendError,
} from "../../../messaging/chat-sdk-surface.js";
import { splitOutboundBody } from "../../../messaging/messaging-platforms.js";
import { createLinePlatform } from "./line-messaging.js";
import { LINE_TEXT_LIMIT, lineOutbound, linePlainText } from "./line-text.js";

const SECRET = "line-channel-secret";
const USER = "U1234";
const context = {
  operationId: "test",
  traceId: "test",
  spaceId: "",
  userId: "",
  signal: new AbortController().signal,
};

interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function setup(answer: (url: string) => Response | undefined = () => undefined) {
  const calls: Call[] = [];
  const clock = { now: 1_000_000 };
  const platform = createLinePlatform({
    accessToken: "line-token",
    channelSecret: SECRET,
    mediaMaxBytes: 16,
    contentRetryMs: 0,
    now: () => clock.now,
    fetch: (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : {},
        headers: init?.headers as Record<string, string>,
      });
      const custom = answer(url);
      if (custom) return custom;
      if (url.includes("/profile/")) return Response.json({ displayName: "Somchai" });
      if (url.endsWith("/bot/info")) return Response.json({ basicId: "@abc123" });
      return Response.json({ sentMessages: [{ id: `sent-${calls.length}` }] });
    }) as typeof fetch,
  });
  const surface = new ChatSdkMessagingSurface([platform]);
  const inbound: MessagingInboundMessage[] = [];
  surface.onInbound(async (event) => {
    if (event.type === "message") inbound.push(event);
  });
  const deliver = async (events: unknown[], signature?: string | null) => {
    const body = JSON.stringify({ destination: "Ubot", events });
    const signed = createHmac("sha256", SECRET).update(body).digest("base64");
    const value = signature === undefined ? signed : signature;
    const response = await surface.handleWebhook(
      "line",
      new Request("https://app.test/api/v1/messaging/webhook/line", {
        method: "POST",
        headers: value === null ? {} : { "x-line-signature": value },
        body,
      }),
    )!;
    return response.status;
  };
  const sends = () => calls.filter((call) => call.url.includes("/message/"));
  const send = (body: string, idempotencyKey = "msg:1") =>
    surface.sendToThread({ threadId: `line:${USER}`, body, idempotencyKey }, context);
  return { calls, clock, platform, surface, inbound, deliver, sends, send };
}

function textEvent(id = "100", extra: Record<string, unknown> = {}) {
  return {
    type: "message",
    mode: "active",
    timestamp: 1_000_000,
    source: { type: "user", userId: USER },
    replyToken: `token-${id}`,
    deliveryContext: { isRedelivery: false },
    message: { id, type: "text", text: "สวัสดี" },
    ...extra,
  };
}

describe("LINE webhook", () => {
  it("takes a signed direct message with the sender's name", async () => {
    const { deliver, inbound } = setup();
    expect(await deliver([textEvent()])).toBe(200);
    expect(inbound).toMatchObject([
      {
        provider: "line",
        threadId: `line:${USER}`,
        isDirect: true,
        from: USER,
        fromLabel: "Somchai",
        handle: "100",
        content: "สวัสดี",
      },
    ]);
  });

  it("refuses a forged or unsigned delivery before reading it", async () => {
    const { deliver, inbound, calls } = setup();
    const forged = createHmac("sha256", "other").update("{}").digest("base64");
    expect(await deliver([textEvent()], forged)).toBe(401);
    expect(await deliver([textEvent()], null)).toBe(401);
    expect(await deliver([textEvent()], "abc")).toBe(401);
    expect(inbound).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("processes a redelivered message once", async () => {
    const { deliver, inbound } = setup();
    await deliver([textEvent()]);
    await deliver([textEvent("100", { deliveryContext: { isRedelivery: true } })]);
    expect(inbound).toHaveLength(1);
  });

  it("ignores groups, standby events and follows", async () => {
    const { deliver, inbound } = setup();
    await deliver([
      textEvent("1", { source: { type: "group", groupId: "C1", userId: USER } }),
      textEvent("2", { mode: "standby" }),
      { type: "follow", source: { type: "user", userId: USER } },
    ]);
    expect(inbound).toEqual([]);
  });

  it("hands over files that download with the bot's token, held to the upload limit", async () => {
    let asked = 0;
    const { deliver, inbound, calls } = setup((url) => {
      if (url.endsWith("/big/content")) return new Response("x".repeat(17));
      if (url.endsWith("/clip/content")) {
        asked += 1;
        return asked === 1 ? new Response(null, { status: 202 }) : new Response("sound");
      }
      return undefined;
    });
    await deliver([
      textEvent("1", {
        message: { id: "big", type: "file", fileName: "notes.pdf", fileSize: 17 },
      }),
      textEvent("2", {
        message: { id: "clip", type: "audio", contentProvider: { type: "line" } },
      }),
    ]);
    const [file, audio] = inbound.map((message) => message.attachments![0]!);
    expect(file).toMatchObject({ name: "notes.pdf", size: 17 });
    await expect(file!.fetch()).rejects.toThrow("upload limit");
    expect(audio).toMatchObject({ name: "audio.m4a", mimeType: "audio/mp4" });
    expect(Buffer.from(await audio!.fetch()).toString()).toBe("sound");
    expect(calls.at(-1)).toMatchObject({
      url: "https://api-data.line.me/v2/bot/message/clip/content",
      headers: { authorization: "Bearer line-token" },
    });
  });

  it("publishes the account id people open it by", async () => {
    const { surface } = setup();
    expect(await surface.resolveAddresses()).toEqual({ line: "@abc123" });
  });
});

describe("LINE replies", () => {
  it("replies free once per token, then pushes", async () => {
    const { deliver, send, sends } = setup();
    await deliver([textEvent()]);
    await send("one", "msg:1");
    await send("two", "msg:1:2");
    expect(sends().map((call) => [call.url.split("/").at(-1), call.body])).toEqual([
      ["reply", { replyToken: "token-100", messages: [{ type: "text", text: "one" }] }],
      ["push", { to: USER, messages: [{ type: "text", text: "two" }] }],
    ]);
  });

  it("gives two sends at once one token between them", async () => {
    const { deliver, send, sends } = setup();
    await deliver([textEvent()]);
    await Promise.all([send("one", "a"), send("two", "b")]);
    expect(
      sends()
        .map((call) => call.url.split("/").at(-1))
        .sort(),
    ).toEqual(["push", "reply"]);
  });

  it("pushes once the token is too old, or LINE refuses it", async () => {
    const stale = setup();
    await stale.deliver([textEvent()]);
    stale.clock.now += 60_000;
    await stale.send("late");
    expect(stale.sends().map((call) => call.url.split("/").at(-1))).toEqual(["push"]);

    const refused = setup((url) =>
      url.endsWith("/reply")
        ? Response.json({ message: "Invalid reply token" }, { status: 400 })
        : undefined,
    );
    await refused.deliver([textEvent()]);
    await refused.send("again");
    expect(refused.sends().map((call) => call.url.split("/").at(-1))).toEqual(["reply", "push"]);
  });

  it("repeats a push under one retry key and takes an accepted one as sent", async () => {
    let failed = false;
    const { send, sends } = setup((url) => {
      if (!url.endsWith("/push")) return undefined;
      if (!failed) {
        failed = true;
        return new Response("oops", { status: 500 });
      }
      return Response.json(
        { message: "The retry key is already accepted", sentMessages: [{ id: "earlier" }] },
        { status: 409 },
      );
    });
    await expect(send("hi")).rejects.toMatchObject({ permanent: false });
    await expect(send("hi")).resolves.toEqual({ handle: "earlier" });
    const keys = sends().map((call) => call.headers["x-line-retry-key"]);
    expect(keys[0]).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-8[\da-f]{3}-[\da-f]{12}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("gives up with a reason when the month's messages are used up", async () => {
    const refuse = (message: string) =>
      setup((url) =>
        url.endsWith("/push") ? Response.json({ message }, { status: 429 }) : undefined,
      );
    const quota = await refuse("You have reached your monthly limit.")
      .send("hi")
      .catch((error: unknown) => error);
    expect(quota).toBeInstanceOf(MessagingSendError);
    expect(quota).toMatchObject({ permanent: true, errorCode: "quota_exceeded" });
    await expect(
      refuse("The API rate limit has been exceeded. Try again later.").send("hi"),
    ).rejects.toMatchObject({ permanent: false, errorCode: undefined });
  });

  it("sends Markdown as readable plain text", async () => {
    const { send, sends } = setup();
    await send("## Plan\n\n1. **Buy** [milk](https://example.com/milk)\n2. `rest`\n\n> quoted");
    expect(sends()[0]!.body.messages).toEqual([
      {
        type: "text",
        text: "Plan\n\n1. Buy milk (https://example.com/milk)\n2. rest\n\n> quoted",
      },
    ]);
  });
});

describe("LINE splitting", () => {
  const graphemes = new Intl.Segmenter("th", { granularity: "grapheme" });
  const characters = (text: string) =>
    [...graphemes.segment(text)].map(({ segment }) => segment).filter((part) => part.trim());
  const thai = fc
    .array(fc.constantFrom("ก", "กี่", "ที่", "น้ำ", "ปั๊", "ผู้", "เกี๊ยว", "😀", " "), {
      minLength: 1,
      maxLength: 8,
    })
    .map((words) => words.join(""));

  it("keeps every part within 5,000 units without parting a Thai mark from its letter", () => {
    fc.assert(
      fc.property(thai, fc.integer({ min: 1, max: 3 }), (unit, parts) => {
        const body = unit.repeat(Math.ceil((parts * LINE_TEXT_LIMIT) / unit.length)).trim();
        if (!body) return;
        const split = splitOutboundBody(lineOutbound, body);
        for (const part of split) {
          expect(linePlainText(part).length).toBeLessThanOrEqual(LINE_TEXT_LIMIT);
        }
        expect(split.flatMap(characters)).toEqual(characters(body));
      }),
      { seed: 42, numRuns: 20 },
    );
  });
});
