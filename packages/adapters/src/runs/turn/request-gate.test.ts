import type { Run } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { goalRunNonce } from "../../goals/goal-advance.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { createReplyState } from "../lifecycle/run-progress.js";
import { checksBeforeEnding, runEvidence } from "./request-gate.js";

const SECRET = "fixture-secret-value";
const open = [
  { words: "email Sam", paragraph: "Never email Kim, but email Sam" },
  { words: "email Kim", paragraph: "Never email Kim, but email Sam" },
];

async function finishedReply(assembled: string) {
  const prisma = { message: { findMany: async () => [] } };
  const reply = await createReplyState({ prisma } as unknown as ExecutorDeps, {} as Run, []);
  reply.assembled = assembled;
  const call = (executionId: string, tool: string, args: object, inCode = false) => {
    const kept = JSON.stringify(args);
    reply.toolCalls.push({ label: tool, executionId, tool, ...(inCode ? { args: kept } : {}) });
    reply.toolStepCalls.set(executionId, inCode ? { viaCodeMode: true } : { arguments: kept });
  };
  const evidence = () =>
    runEvidence(
      {
        secrets: [SECRET],
        groupReplyOptional: false,
        allowSilentEmptyRun: true,
        state: { reply },
      } as unknown as RunContext,
      open,
    );
  return { reply, call, evidence };
}

it("looks before chats and routines end, not where a check would come too late or twice", () => {
  const checks = (run: object = {}, rest: object = {}, variant = "tracked") =>
    checksBeforeEnding({
      deps: { experiments: { variant: () => variant } },
      run: { userId: "user-1", trigger: "user", ...run },
      source: {},
      groupReplyOptional: false,
      ...rest,
    } as unknown as RunContext);
  expect(checks()).toBe(true);
  expect(checks({ trigger: "routine" })).toBe(true);
  expect(checks({}, {}, "control")).toBe(false);
  expect(checks({}, { source: { voiceCall: true } })).toBe(false);
  expect(checks({}, { groupReplyOptional: true })).toBe(false);
  expect(checks({ clientNonce: goalRunNonce("goal-1", 2) })).toBe(false);
  expect(checks({ retryOfRunId: "run-0" })).toBe(false);
});

describe("what a finished run is judged on", () => {
  it("shows each part's paragraph once, every message sent, and how each call ended", async () => {
    const { reply, call, evidence } = await finishedReply("Sam knows.");
    reply.midTurnUserTexts.push("Looking for the address.");
    call("1", "send_email", { to: "sam@example.test", token: SECRET }, true);
    call("2", "send_email", { to: "kim@example.test" });
    call("3", "write_file", { path: "a.txt" });
    reply.toolOutcomes.set("1", "succeeded").set("2", "failed");
    reply.toolStepCalls.set("2", {
      ...reply.toolStepCalls.get("2"),
      result: "The user denied this action.",
    });
    const found = evidence();
    expect(found).toMatchObject({
      request: open[0]!.paragraph,
      parts: ["email Sam", "email Kim"],
      reply: "Looking for the address.\n\nSam knows.",
    });
    const [first, second, third] = found!.actions.split("\n");
    expect(first).toMatch(/^send_email .*sam@example\.test.* succeeded$/);
    expect(second).toMatch(/kim@example\.test.* failed: The user denied this action\.$/);
    expect(third).toMatch(/a\.txt.* no result$/);
    expect(JSON.stringify(found)).not.toContain(SECRET);
  });

  it("keeps every call of a long run, with a mark where its arguments were cut", async () => {
    const { call, evidence } = await finishedReply("Done.");
    for (let index = 0; index < 300; index++)
      call(String(index), "send_email", { to: `person-${index}`, body: "x".repeat(900) });
    const lines = evidence()!.actions.split("\n");
    expect(lines).toHaveLength(300);
    for (const [index, line] of lines.entries()) {
      expect(line).toContain(`person-${index}`);
      expect(line).toContain("[cut]");
    }
  });

  it("judges nothing when the reply itself would have to be cut", async () => {
    const { evidence } = await finishedReply("x".repeat(100_000));
    expect(evidence()).toBeUndefined();
  });

  it("reads a chosen silence as no reply", async () => {
    const { evidence } = await finishedReply("NO_RESPONSE");
    expect(evidence()?.reply).toBe("");
  });
});
