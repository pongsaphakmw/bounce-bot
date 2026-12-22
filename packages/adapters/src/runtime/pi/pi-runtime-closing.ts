import type { Agent } from "@earendil-works/pi-agent-core";
import type { RunSpendLimit } from "@rakazo/adapter-kit";
import { SPEND_LIMIT_CLOSING_PROMPT } from "../../runs/assembly/continuation.prompt.js";
import type { FallbackStreamState } from "./pi-runtime-fallback.js";
import { MAX_SELF_RECOVERIES_PER_RUN } from "./pi-runtime-fallback.js";
import type { TurnOutput } from "./pi-runtime-output.js";

/**
 * Closes a turn that reached its spending limit with one short reply, paid from the room the limit
 * kept for it. The request goes after everything the model already read; only the error that stands
 * for the refused call, which the model never saw, is taken out.
 */
export async function writeClosingReply(
  agent: Agent,
  output: TurnOutput,
  fallbackState: FallbackStreamState,
  limit: RunSpendLimit,
) {
  const { messages } = agent.state;
  const last = messages.at(-1);
  if (last?.role === "assistant" && last.stopReason === "error")
    agent.state.messages = messages.slice(0, -1);
  agent.clearAllQueues();
  // A reply that runs out of room or is cut off is not asked for again.
  fallbackState.selfRecoveries = MAX_SELF_RECOVERIES_PER_RUN;
  limit.close();
  output.startClosingReply();
  await agent.prompt({
    role: "user",
    content: SPEND_LIMIT_CLOSING_PROMPT,
    timestamp: Date.now(),
  });
}
