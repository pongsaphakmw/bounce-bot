import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { AcpAgentDescriptor } from "./acp-agent.js";

/**
 * Counts the prompts a CLI works on. The CLI makes its model calls itself and reports what they
 * used only once the prompt ends, so a spending limit holds one amount for the whole prompt.
 */
export function acpUsage(
  request: AgentRunRequest,
  descriptor: AcpAgentDescriptor,
  push: (event: AgentRuntimeEvent) => void,
) {
  const { callObserver, billing } = request.model;
  const observer = request.spendLimit?.observer(callObserver) ?? callObserver;
  const operationKind = request.usageOperationKind ?? "answer";
  let callId = randomUUID();
  let reservation: string | undefined;
  return {
    /** Before each prompt. Throws when a spending limit leaves no room for it. */
    async begin(): Promise<void> {
      callId = randomUUID();
      reservation = await observer?.beforeCall({
        callId,
        runId: request.runId,
        operationKind,
        provider: descriptor.id,
        modelId: request.model.id,
        inputTokensEstimate: 0,
        maxOutputTokens: null,
        billing,
      });
    },
    /** Usage is reported only when the CLI gives it; the plan pays, so its cost is unknown. */
    async report(raw: unknown): Promise<void> {
      if (!raw || typeof raw !== "object") return;
      const reported = raw as Record<string, unknown>;
      const count = (name: string) =>
        typeof reported[name] === "number" ? (reported[name] as number) : null;
      const usage = {
        inputTokens: count("inputTokens"),
        outputTokens: count("outputTokens"),
        cacheReadTokens: count("cachedReadTokens"),
        cacheWriteTokens: count("cachedWriteTokens"),
        reasoningTokens: count("thoughtTokens"),
        totalTokens: count("totalTokens"),
        costUsd: null,
      };
      if (observer && reservation !== undefined) await observer.afterCall(reservation, usage);
      reservation = undefined;
      const event: Extract<AgentRuntimeEvent, { type: "usage" }> = {
        type: "usage",
        provider: descriptor.id,
        model: request.model.id,
        callId,
        operationKind,
        ...(billing ? { billing } : {}),
        ...usage,
      };
      if (!request.onUsage) {
        push(event);
        return;
      }
      try {
        await request.onUsage(event);
      } catch (error) {
        // As in the runtime this one wraps: the consumer records it instead, and the turn did run.
        push(event);
        throw error;
      }
      push({ ...event, accounted: true });
    },
  };
}
