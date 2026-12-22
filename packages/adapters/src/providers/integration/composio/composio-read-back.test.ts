import { describe, expect, it } from "vitest";
import { missingItem } from "./composio-errors.js";
import { composioBatchReadBack, composioReadBack } from "./composio-read-back.js";

const gmail = composioReadBack("GMAIL_SEND_EMAIL")!;
const lost = gmail.lost!;
const WRITE = { recipient_email: "ana@example.test", subject: "Friday", body: "See you" };
const answer = (data: unknown) => ({ data, logId: "log" });

describe("an email the mailbox gave an id", () => {
  it("is there only when the read returns that id", () => {
    const sent = answer({ messageId: "m1" });

    expect(gmail.args(WRITE, sent)).toMatchObject({ message_id: "m1" });
    expect(gmail.args(WRITE, answer({}))).toBeUndefined();
    expect(gmail.there(answer({ messageId: "m1" }), WRITE, sent)).toBe(true);
    expect(gmail.there(answer({ messageId: "m2" }), WRITE, sent)).toBeUndefined();
  });
});

describe("an email sent through the batch tool", () => {
  const item = { tool_slug: "GMAIL_SEND_EMAIL", arguments: WRITE, account: "ca_1" };
  const response = (data: unknown, successful = true) => ({
    tool_slug: "ACTION",
    response: { successful, data },
  });
  const batchAnswer = (...results: unknown[]) => answer({ results });
  const one = { tools: [item], session_id: "s1" };
  const only = composioBatchReadBack(one)!;
  const sent = batchAnswer(response({ messageId: "m1" }));

  it("is read by the same batch tool, on the account the email went from", () => {
    expect(only.tool).toBe("COMPOSIO_MULTI_EXECUTE_TOOL");
    expect(only.args(one, sent)).toEqual({
      tools: [
        {
          tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
          arguments: { message_id: "m1", format: "minimal" },
          account: "ca_1",
        },
      ],
      session_id: "s1",
    });
    expect(only.lost!.args(one, new Date())).toMatchObject({
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "ca_1" }],
    });
    expect(only.there(batchAnswer(response({ messageId: "m1" })), one, sent)).toBe(true);
  });

  it.each([
    ["a failed action", batchAnswer(response({ messageId: "m1" }, false))],
    ["two answers", batchAnswer(response({ messageId: "m1" }), response({ messageId: "m2" }))],
    ["another form", answer({ messageId: "m1" })],
  ])("names no email to read after %s", (_case, result) => {
    expect(only.args(one, result)).toBeUndefined();
    expect(only.there(result, one, sent)).toBeUndefined();
  });

  it.each([
    ["two actions", [item, item]],
    ["an action nobody can read back", [{ ...item, tool_slug: "GMAIL_DELETE_DRAFT" }]],
    ["arguments that are not an object", [{ ...item, arguments: "{}" }]],
    ["no action", []],
  ])("is not read back for %s", (_case, tools) => {
    expect(composioBatchReadBack({ tools })).toBeUndefined();
  });

  it("is missing only when the one read says so", () => {
    const missing = response({ status_code: 404 }, false);

    expect(missingItem({ results: [missing] })).toEqual({ reason: "not_found" });
    expect(missingItem({ results: [missing, response({})] })).toEqual({});
  });
});

describe("an email whose answer was lost", () => {
  const since = new Date(Date.now() - 1_500);
  const message = (over: object = {}) => ({
    to: "Ana <ana@example.test>",
    subject: "Friday",
    internalDate: String(since.getTime()),
    ...over,
  });
  const count = (messages: unknown[], more: object = {}, write: Record<string, unknown> = WRITE) =>
    lost.matches(answer({ messages, ...more }), write, since);

  it.each([
    ["several people", { ...WRITE, recipient_email: "ana@example.test, bo@example.test" }],
    ["nobody", { subject: "Friday" }],
    ["no subject", { ...WRITE, subject: "" }],
  ])("is not looked for when it went to %s", (_case, write) => {
    expect(lost.args(write, since)).toBeUndefined();
  });

  it("matches the exact recipient and subject since the attempt", () => {
    expect(lost.args(WRITE, since)).toMatchObject({
      query: "to:ana@example.test newer_than:2d",
      label_ids: ["SENT"],
    });
    expect(
      count([
        message(),
        message({ subject: "Re: Friday" }),
        message({ to: "ana@example.test.invalid" }),
        message({ internalDate: String(since.getTime() - 60_000) }),
      ]),
    ).toBe(1);
    expect(count([message(), message()], {}, { to: "ana@example.test", subject: "Friday" })).toBe(
      2,
    );
    expect(count([])).toBe(0);
  });

  it("settles nothing on a page that may leave out a match", () => {
    expect(count([message()], { nextPageToken: "next" })).toBeUndefined();
    expect(count(Array.from({ length: 50 }, () => message({ subject: "Other" })))).toBeUndefined();
    expect(count([message(), { subject: "Friday" }])).toBeUndefined();
    expect(lost.matches({ error: "refused" }, WRITE, since)).toBeUndefined();
  });
});
