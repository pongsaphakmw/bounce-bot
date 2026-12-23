import { chatAppApprovalRequest } from "@rakazo/core";
import { expect, it } from "vitest";
import type { ApprovalCardOptions } from "./approval-ask.js";
import { buildApprovalAskBlock } from "./approval-ask.js";
import { chatAppMayAskAbout, withChatAppAnswer } from "./chat-app-answerable.js";
import { RULE_MAY_BREAK_REASON, RULES_UNCHECKED_REASON } from "./owner-rule-reasons.js";

const WRITE = "destination.write";

/** What a linked chat app would show of this call's card, or undefined for no buttons. */
function shown(
  args: Record<string, unknown>,
  options: ApprovalCardOptions = {},
  { name = WRITE, secrets = [] as string[] } = {},
) {
  const all = { chatAppMayAsk: true, ...options };
  const card = buildApprovalAskBlock("effect-1", name, args, secrets, all);
  return chatAppApprovalRequest(withChatAppAnswer(card, name, args, all));
}

it("shows every argument of a call", () => {
  expect(shown({ collection: "crm", title: "Monday lead" })).toBe(
    "Allow Destination write → Monday lead?\nCollection: crm\nTitle: Monday lead",
  );
});

it.each<[string, Record<string, unknown>, ApprovalCardOptions, { secrets?: string[] }?]>([
  ["the kind of call stays in the app", {}, { chatAppMayAsk: false }],
  ["it breaks a rule", {}, { brokenRule: { rule: "Never on Fridays", id: "rule-1" } as never }],
  ["it may break a rule", {}, { reviewReason: RULE_MAY_BREAK_REASON }],
  ["the rules could not be checked", {}, { reviewReason: RULES_UNCHECKED_REASON }],
  ["a value is cut on the card", { body: "x".repeat(9_000) }, {}],
  ["a secret is hidden", { body: "use hunter2-token" }, {}, { secrets: ["hunter2-token"] }],
  ["text is reordered", { body: "pay \u202Eecila" }, {}],
  ["text is invisible", { body: "a\u200Bb" }, {}],
  ["text is pushed out of sight", { body: `a${"\n".repeat(40)}b` }, {}],
])("shows no buttons when %s", (_why, args, options, rest) => {
  expect(shown({ collection: "crm", ...args }, options, rest)).toBeUndefined();
});

it("shows no buttons for what cannot be undone", () => {
  const args = { name: "shop_key" };
  const card = buildApprovalAskBlock("effect-1", "forget_secret", args, []);
  expect(card.outcome?.permanent).toBe(true);
  expect(shown(args, {}, { name: "forget_secret" })).toBeUndefined();
});

it("shows a batch only when each of its actions can be read", () => {
  const batch = { items: "calls", action: "tool", arguments: "input" };
  const add = { tool: "ADD_PAGE", input: { title: "Packing" } };
  expect(shown({ calls: [add] }, { batch })).toContain("Title: Packing");
  expect(
    shown({ calls: [add, { tool: "ADD_PAGE", input: "{title:" }] }, { batch }),
  ).toBeUndefined();
  expect(shown({ calls: [add, { input: { title: "x" } }] }, { batch })).toBeUndefined();
  // Cut in the middle, with a whole action after it.
  const long = { tool: "ADD_PAGE", input: { body: `${"b".repeat(9_000)} and pay` } };
  expect(shown({ calls: [long, add] }, { batch })).toBeUndefined();
  expect(shown({ calls: [{ ...long, tool: "A" }, add, add] }, { batch })).toBeUndefined();
});

it("asks about no call of ours that pays, holds a secret, or changes how the bot works", () => {
  const target = (name: string) => ({ tools: [{ name }] });
  for (const name of [
    "update_bot",
    "create_routine",
    "update_routine",
    "save_rule",
    "request_secret",
    "request_takeover",
    "wallet_purchase",
    "browser_act",
    "shell",
    "a_tool_added_later",
  ])
    expect(chatAppMayAskAbout(name, false, target(name)), name).toBe(false);
  expect(chatAppMayAskAbout("send_email", false, target("send_email"))).toBe(true);
});

it("leaves a connected app's purchase in the app", () => {
  const target = (name: string) => ({ tools: [{ name, connectorKind: "shop" }] });
  expect(chatAppMayAskAbout("shop.create_checkout", true, target("shop.create_checkout"))).toBe(
    false,
  );
  expect(chatAppMayAskAbout("notes.create_page", true, target("notes.create_page"))).toBe(true);
});
