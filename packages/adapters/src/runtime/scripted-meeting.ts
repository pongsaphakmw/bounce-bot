import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { SUGGEST_NEXT_STEPS } from "../meetings/next-steps.tool-definition.js";

/**
 * A sent recording is acknowledged, and each "next step: …" said in it goes on the card. Nothing
 * else in the recording is acted on.
 */
export function meetingScript(prompt: string): NonNullable<AgentRunRequest["script"]> {
  const items = [...prompt.matchAll(/next step: ([^\n]+)/gi)].map((match) => match[1]!.trim());
  return [
    ...(items.length ? [{ toolCalls: [{ name: SUGGEST_NEXT_STEPS, args: { items } }] }] : []),
    { assistant: "Meeting transcript received.", complete: true },
  ];
}
