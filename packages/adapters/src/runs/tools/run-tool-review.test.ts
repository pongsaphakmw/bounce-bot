import type { RunSpendLimit } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { SpendLimitReachedError } from "../../billing/run-spend-limit.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolReview } from "./run-tool-review.js";
import { reviewToolCall } from "./run-tool-review.js";

it("denies an action whose approval check no longer fits the spending limit, instead of asking", async () => {
  const update = vi.fn();
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const spendLimit = { reached: undefined } as { reached: RunSpendLimit["reached"] };
  const ctx = {
    deps: { prisma: { externalEffect: { update, updateMany } } },
    run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
    runId: "run-1",
    bot: { id: "bot-1", name: "Helper", description: "" },
    thread: { id: "thread-1" },
    task: { prompt: "Send the note." },
    context: { signal: new AbortController().signal },
    secrets: [],
    source: { ownerStartedRun: true },
    state: { outsideText: [] },
    trust: {
      loadOwnerWords: async () => "Send the note.",
      loadEarlierOwnerMessages: async () => [],
    },
    spendLimit,
  } as unknown as RunContext;
  const review = {
    name: "send_note",
    args: { text: "hi" },
    connectorKind: "fixture",
    gated: true,
    matchingRules: [],
    applied: { effect: { id: "effect-1" } },
    checking: {
      injectedReview: {
        describe: () => ({ id: "fixture" }),
        review: async () => {
          spendLimit.reached = "spend_limit";
          throw new SpendLimitReachedError();
        },
      },
    },
  } as unknown as ToolReview;

  await expect(reviewToolCall(ctx, review)).rejects.toThrow(SpendLimitReachedError);
  expect(updateMany).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      where: { id: "effect-1", status: "intended" },
      data: expect.objectContaining({ status: "denied" }),
    }),
  );
  expect(update).not.toHaveBeenCalled();
});
