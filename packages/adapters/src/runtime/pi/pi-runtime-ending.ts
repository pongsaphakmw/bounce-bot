import type { Agent } from "@earendil-works/pi-agent-core";
import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { ToolHost } from "./tools/pi-runtime-tools.js";

/**
 * Sends the run's executor an event it answers and holds the turn until it does. A stopped run is
 * not held: it gets `whenStopped`.
 */
export function askConsumer<Answer>(
  { queue, signal }: Pick<ToolHost, "queue" | "signal">,
  whenStopped: Answer,
  event: (answer: (value: Answer) => void) => AgentRuntimeEvent,
): Promise<Answer> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(whenStopped);
    const stop = () => resolve(whenStopped);
    signal.addEventListener("abort", stop, { once: true });
    queue.push(
      event((value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      }),
    );
  });
}

/** What the finished reply passed over, by the run's executor. None unless the run asked for it. */
export async function partsPassedOver(
  host: Pick<ToolHost, "queue" | "signal" | "request">,
  agent: Pick<Agent, "hasQueuedMessages">,
): Promise<readonly string[]> {
  // Queued output of a finished shell already sends the turn on.
  if (!host.request.confirmsEnding || agent.hasQueuedMessages()) return [];
  return askConsumer<readonly string[]>(host, [], (answer) => ({ type: "ending", answer }));
}
