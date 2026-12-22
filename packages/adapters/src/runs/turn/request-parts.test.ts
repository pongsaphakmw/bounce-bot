import { describe, expect, it, vi } from "vitest";
import {
  LONG_REQUEST_CHARS,
  MAX_REQUEST_CHARS,
  mayAskSeveral,
  ownParagraphs,
  splitRequest,
} from "./request-parts.js";
import type { CheckModel } from "./run-check.js";

const several = (text: string) => mayAskSeveral(ownParagraphs(text));

/** A chat model that answers with this JSON. */
function chat(reply: unknown) {
  const json = vi.fn(async (_ask: { instructions: string; prompt: string }) => reply);
  return { json, model: { kind: "chat", name: "fake/chat", json } satisfies CheckModel };
}

/** A model that can only pick; `pick` decides each question from the words it is about. */
function picker(decide: (words: string, list: "lines" | "open") => string | "unsure") {
  const pick = vi.fn(
    async (
      state: Record<string, unknown>,
      questions: Record<string, { instructions: string; criteria: Record<string, string> }>,
    ) => ({
      name: "fake/picker",
      picks: Object.fromEntries(
        Object.keys(questions).map((id) => {
          const [, kind, number] = /^(line|open)(\d+)$/.exec(id)!;
          const list = kind === "line" ? "lines" : "open";
          const choice = decide((state[list] as Record<string, string>)[number!]!, list);
          return [id, choice === "unsure" ? choice : { choice, confidence: 0.99 }] as const;
        }),
      ),
    }),
  );
  return { pick, model: { kind: "choices", pick } satisfies CheckModel };
}

const words = (split: Awaited<ReturnType<typeof splitRequest>>) =>
  split?.parts.map((part) => part.words);

describe("mayAskSeveral", () => {
  it("goes by lines and length, never by words", () => {
    expect(several("Fix the login, then update the docs and tell Sam")).toBe(false);
    expect(several("- fix the login\n- update the docs")).toBe(true);
    expect(several("แก้หน้าล็อกอิน\nอัปเดตเอกสาร")).toBe(true);
    expect(several("x".repeat(LONG_REQUEST_CHARS - 1))).toBe(false);
    expect(several("x".repeat(LONG_REQUEST_CHARS))).toBe(true);
  });

  it("does not count quotes, code or blank lines", () => {
    expect(several("Why?\n\n> one\n> two\nlazy end of the quote\n\n```\nthree\nfour\n```\n")).toBe(
      false,
    );
  });
});

describe("ownParagraphs", () => {
  it("marks where quotes and code were left out", () => {
    expect(ownParagraphs("Fix this:\n```\nrm -rf\n```\nand deploy\n\n> do that\n\nThanks")).toEqual(
      ["Fix this:\n[…]\nand deploy\n\n[…]", "Thanks"],
    );
  });

  it("keeps a list with the line that introduces it", () => {
    const text = "Do not do these:\n\n- email customer A\n\n- delete the backup\n  or its copies";
    expect(ownParagraphs(`Hello\n \n${text}\n\nThanks`)).toEqual(["Hello", text, "Thanks"]);
  });
});

describe("splitRequest", () => {
  const list = ["Please:\n- fix the login\n- update the docs\n- fix the login"];

  it("keeps the passages a chat model copied, in the message's order", async () => {
    const { model, json } = chat({ requests: ["update the docs", "- fix the login"] });
    expect(await splitRequest(model, list, [])).toEqual({
      paragraphs: list,
      parts: [
        { words: "- fix the login", paragraph: 0 },
        { words: "update the docs", paragraph: 0 },
      ],
      withdrawn: [],
    });
    expect(json).toHaveBeenCalledOnce();
    expect(json.mock.calls[0]![0].prompt).not.toContain("<open>");
  });

  it("finds a place for each repeated request and none for a passage inside another", async () => {
    const { model } = chat({
      requests: ["fix the login", "fix the login", "fix the login", "the docs", "update the docs"],
    });
    expect(words(await splitRequest(model, list, []))).toEqual([
      "fix the login",
      "update the docs",
      "fix the login",
    ]);
  });

  it("drops words that do not stand in the message", async () => {
    const { model } = chat({ requests: ["fix the login", "Update the docs.", "email Sam", " "] });
    expect(words(await splitRequest(model, list, []))).toEqual(["fix the login"]);
  });

  it("takes an answer of nothing but made-up words as no answer", async () => {
    const { model } = chat({ requests: ["email Sam"] });
    expect(await splitRequest(model, list, [])).toBeUndefined();
  });

  it("stores the paragraph a passage was cut from, so its meaning cannot turn", async () => {
    const message = ["Hi!", "Never email customer A, but fix the login."];
    const { model } = chat({ requests: ["email customer A", "fix the login"] });
    expect(await splitRequest(model, message, [])).toEqual({
      paragraphs: [message[1]],
      parts: [
        { words: "email customer A", paragraph: 0 },
        { words: "fix the login", paragraph: 0 },
      ],
      withdrawn: [],
    });
  });

  it("reads words copied from the escaped prompt", async () => {
    const message = ["Rename a<b> & c\nthen explain &lt;"];
    const { model, json } = chat({ requests: ["Rename a&lt;b&gt; &amp; c", "explain &lt;"] });
    expect(words(await splitRequest(model, message, []))).toEqual([
      "Rename a<b> & c",
      "explain &lt;",
    ]);
    expect(json.mock.calls[0]![0].prompt).toContain("Rename a&lt;b&gt; &amp; c");
  });

  it.each([
    ["prose", undefined],
    ["another shape", { requests: "fix the login" }],
    ["no list", {}],
  ])("has no split for an unreadable answer: %s", async (_name, reply) => {
    expect(await splitRequest(chat(reply).model, list, [])).toBeUndefined();
  });

  it("reads a message that asks for nothing as an empty list", async () => {
    expect(await splitRequest(chat({ requests: [] }).model, ["Thanks!\nGreat work."], [])).toEqual({
      paragraphs: [],
      parts: [],
      withdrawn: [],
    });
  });

  it("closes an open part only on words of the new message", async () => {
    const open = ["fix the login", "update the docs"];
    const { model, json } = chat({
      requests: ["email Sam"],
      withdrawn: [
        { id: 2, words: "skip the docs" },
        { id: 1, words: "forget the login" },
        { id: 3, words: "skip the docs" },
        { id: 0, words: "skip the docs" },
      ],
    });
    expect(await splitRequest(model, ["skip the docs and email Sam"], open)).toMatchObject({
      parts: [{ words: "email Sam" }],
      withdrawn: [1],
    });
    expect(json.mock.calls[0]![0].prompt).toContain("2. update the docs");
  });

  it("offers a model that only picks the message's own lines, all in one call", async () => {
    const { model, pick } = picker((line) => (/login|docs/.test(line) ? "request" : "other"));
    expect(await splitRequest(model, list, [])).toEqual({
      paragraphs: list,
      parts: [
        { words: "fix the login", paragraph: 0 },
        { words: "update the docs", paragraph: 0 },
        { words: "fix the login", paragraph: 0 },
      ],
      withdrawn: [],
    });
    expect(pick).toHaveBeenCalledOnce();
    expect(pick.mock.calls[0]![0]).toMatchObject({
      message: list[0],
      lines: { 1: "Please:", 2: "fix the login" },
    });
  });

  it("offers the sentences of one long line", async () => {
    const line = `The login page fails for new people. ${"Some background follows here. ".repeat(5)}Update the docs too.`;
    const { model } = picker((sentence) => (/login|docs/.test(sentence) ? "request" : "other"));
    expect(words(await splitRequest(model, [line], []))).toEqual([
      "The login page fails for new people.",
      "Update the docs too.",
    ]);
  });

  it("closes and adds nothing a picking model is unsure of", async () => {
    const { model } = picker((line, asked) =>
      asked === "open" ? (/login/.test(line) ? "withdrawn" : "unsure") : "unsure",
    );
    expect(
      await splitRequest(model, ["never mind the login"], ["fix the login", "update the docs"]),
    ).toEqual({ paragraphs: [], parts: [], withdrawn: [0] });
  });

  it("reads a very long message from both ends, in whole paragraphs", async () => {
    const pasted = Array.from({ length: 40 }, (_, index) => `${index} ${"x".repeat(990)}`);
    const { model, json } = chat({ requests: ["Fix the login", "Email Sam"] });
    const message = ["Fix the login", ...pasted, "y".repeat(MAX_REQUEST_CHARS), "Email Sam"];
    expect(words(await splitRequest(model, message, []))).toEqual(["Fix the login", "Email Sam"]);
    const { prompt } = json.mock.calls[0]![0];
    expect(prompt.length).toBeLessThan(MAX_REQUEST_CHARS + 200);
    expect(prompt).toContain("\n\n0 x");
    expect(prompt).toContain("\n\n39 x");
    expect(prompt).not.toContain("\n\n20 x");
  });
});
