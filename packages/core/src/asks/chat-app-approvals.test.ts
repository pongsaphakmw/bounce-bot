import type { MessageBlock } from "@rakazo/contracts";
import { ALLOW_ANY_SITE_ANSWER } from "@rakazo/contracts";
import { expect, it } from "vitest";
import {
  chatAppAllowAnswer,
  chatAppApprovalEnding,
  chatAppApprovalRequest,
  chatAppLateAnswer,
} from "./chat-app-approvals.js";

type Ask = Extract<MessageBlock, { kind: "ask" }>;

const ask = (change: Partial<Ask> = {}): Ask => ({
  kind: "ask",
  text: "Send an email?",
  approvalEffectId: "effect-1",
  status: "pending",
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "deny", label: "Deny" },
  ],
  chatAppMayAnswer: true,
  ...change,
});

it("shows a draft whole, and allows it with the values it shows", () => {
  const values = {
    kind: "email",
    to: "ada@example.test",
    subject: "Hi",
    body: "One\nTwo",
  } as const;
  const draft = ask({ outgoingDraft: { values } as Ask["outgoingDraft"] });
  expect(chatAppApprovalRequest(draft)).toBe(
    "Send an email?\nTo: ada@example.test\nSubject: Hi\n\nOne\nTwo",
  );
  expect(chatAppAllowAnswer(draft)).toContain('"body":"One\\nTwo"');
  expect(chatAppAllowAnswer(ask())).toBe("allow");
});

it("shows nothing of a card its server did not mark, or that is no approval", () => {
  expect(chatAppApprovalRequest(ask({ chatAppMayAnswer: undefined }))).toBeUndefined();
  expect(chatAppApprovalRequest(ask({ approvalEffectId: undefined }))).toBeUndefined();
  expect(chatAppApprovalRequest({ kind: "text", text: "Send an email?" })).toBeUndefined();
});

it.each<[string, string, Partial<Ask> | undefined]>([
  ["Allowed once", "Already answered: Allowed once", { answer: "allow" }],
  [
    "Allowed for this task",
    "Already answered: Allowed for this task",
    { answer: "allow", forTask: "allowed" },
  ],
  ["Always allowed", "Already answered: Always allowed", { answer: "always" }],
  ["Always allowed", "Already answered: Always allowed", { answer: ALLOW_ANY_SITE_ANSWER }],
  ["Denied", "Already answered: Denied", { answer: "deny" }],
  ["Expired", "Expired", { answer: "deny", expired: true }],
  ["No longer waiting", "No longer waiting", undefined],
])("says a request ended as %s", (ending, late, change) => {
  const block = change && ask({ status: "answered", ...change });
  expect([chatAppApprovalEnding(block), chatAppLateAnswer(block)]).toEqual([ending, late]);
});
