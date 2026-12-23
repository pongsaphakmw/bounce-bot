import type { MessageBlock, NextStep } from "@rakazo/contracts";

/** A card of steps the person can start, with the same list as text for readers without the card. */
export function nextStepsBlock(steps: readonly string[]): MessageBlock {
  return {
    kind: "text",
    text: ["Next steps:", ...steps.map((step) => `- ${step}`)].join("\n"),
    nextSteps: steps.map((text) => ({ text })),
  };
}

export function blockNextSteps(block: MessageBlock): NextStep[] | undefined {
  return block.kind === "text" ? block.nextSteps : undefined;
}
