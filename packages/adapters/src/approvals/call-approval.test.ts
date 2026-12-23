import type { ActionApprovalRule } from "@rakazo/core";
import { expect, it } from "vitest";
import { resolveCallApproval } from "./call-approval.js";

const NAME = "NOTES_ADD_PAGE";
const allow: ActionApprovalRule = {
  effect: "always_allow",
  matchKind: "tool",
  matchValue: NAME,
};
const draft = { kind: "email" } as never;
const batch = { items: "tools", action: "tool_slug", arguments: "arguments" };

type Call = Parameters<typeof resolveCallApproval>[1];

function resolve(call: Partial<Call> = {}, rules: ActionApprovalRule[] = []) {
  const name = call.name ?? NAME;
  const ctx = {
    secrets: [],
    trust: { loadApprovalRules: async () => rules, loadTaskRules: async () => [allow] },
  };
  return resolveCallApproval(ctx as never, {
    name,
    args: {},
    executionId: JSON.stringify(["pi-tool", "main", "call-1"]),
    mode: "auto",
    card: {},
    gated: true,
    alwaysAsks: false,
    ignoresAllowRules: false,
    unidentifiedAction: false,
    target: { tools: [{ name: NAME }] },
    ...call,
  });
}

it("counts the run's task answer as an Always allow", async () => {
  await expect(resolve()).resolves.toMatchObject({
    resolved: { decision: "allow", source: "always_allow" },
    offersTask: true,
  });
});

it.each<[string, Partial<Call>]>([
  ["asks a person every time", { alwaysAsks: true }],
  ["skips saved allow rules", { ignoresAllowRules: true }],
  ["names no known action", { unidentifiedAction: true }],
  ["comes from a helper in the run", { executionId: JSON.stringify(["pi-tool", "sub-1", "c"]) }],
  ["sends the built-in email", { name: "send_email" }],
  ["edits a routine", { name: "schedule_update" }],
  ["is a draft to someone", { card: { outgoingDraft: draft } }],
  [
    "is a batch that sends a draft",
    {
      name: "COMPOSIO_MULTI_EXECUTE_TOOL",
      args: { tools: [{ tool_slug: NAME }, { tool_slug: "MAIL_SEND" }] },
      card: { batch: { ...batch, outgoingDrafts: { MAIL_SEND: draft } } as never },
    },
  ],
])("neither covers nor offers a call that %s", async (_case, call) => {
  const { resolved, offersTask } = await resolve(call);
  expect(offersTask).toBe(false);
  expect(resolved.source).not.toBe("always_allow");
});

it("does not cover a call whose card has no Always allow", async () => {
  const { resolved } = await resolve({ card: { onceOnly: true } });
  expect(resolved.source).toBe("default");
});

it.each(["deny", "require_approval"] as const)("gives way to a %s rule", async (effect) => {
  const { resolved, offersTask } = await resolve({}, [{ ...allow, effect }]);
  expect(offersTask).toBe(false);
  expect(resolved.decision).toBe(effect === "deny" ? "deny" : "ask");
});
