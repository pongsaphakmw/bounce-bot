import type { HeldStep, MessageBlock, RehearsalList } from "@rakazo/contracts";
import { blockNextSteps } from "./next-steps.js";

/** A run that repeats itself would otherwise fill the chat. */
const MAX_HELD_STEPS = 50;

/** Adds a step a rehearsal held back. The same step again is the run retrying it, so it is one. */
export function withHeldStep(list: RehearsalList | undefined, step: HeldStep): RehearsalList {
  const { held, more = 0 }: RehearsalList = list ?? { held: [] };
  const key = JSON.stringify(step);
  if (held.some((earlier) => JSON.stringify(earlier) === key)) return { ...list, held };
  return held.length < MAX_HELD_STEPS
    ? { ...list, held: [...held, step] }
    : { held, more: more + 1 };
}

/** What a rehearsal did not carry out, with the same list as text for readers without the card. */
export function rehearsalBlock({ held, more }: RehearsalList): MessageBlock {
  return {
    kind: "text",
    text: held.length
      ? [
          "Rehearsal. These steps were not carried out:",
          ...held.map(({ title }) => `- ${title.replace(/\s+/g, " ")}`),
          ...(more ? [`- ${more} more`] : []),
        ].join("\n")
      : "Rehearsal. Nothing would have changed.",
    rehearsal: { held, ...(more ? { more } : {}) },
  };
}

export function blockRehearsal(block: MessageBlock): RehearsalList | undefined {
  return block.kind === "text" ? block.rehearsal : undefined;
}

/** A text block drawn as its own card, with its text as the fallback for older apps. */
export function isTextCardBlock(block: MessageBlock): boolean {
  return Boolean(blockNextSteps(block) ?? blockRehearsal(block));
}
