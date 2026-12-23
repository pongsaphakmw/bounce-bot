import type { MessageBlock } from "@rakazo/contracts";
import { nextStepsBlock } from "@rakazo/core";

/** A summary that ends in the card the server posts, with one step already started. */
export function nextStepsReply(): MessageBlock[] {
  const card = nextStepsBlock([
    "Email Sam the revised quote by Friday",
    "Book a room for 12 (?) people on 14 January",
    "Ask Ana which of the two suppliers from last spring can still deliver before the launch, and what they would charge for it",
    "Share the launch plan with the design team",
  ]);
  if (card.kind === "text") card.nextSteps![3]!.started = true;
  return [
    {
      kind: "text",
      text: "You agreed to launch on 21 January. Sam needs a lower quote first, and the supplier is still open.",
    },
    card,
  ];
}
