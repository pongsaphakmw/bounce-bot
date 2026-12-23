import type { MessageBlock } from "@rakazo/contracts";
import {
  ALLOW_ANY_SITE_ANSWER,
  ALLOW_FOR_TASK_ANSWER,
  ALLOW_FOR_TASK_LABEL,
} from "@rakazo/contracts";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/**
 * A card's answers with "Allow for this task" after "Allow once" when the card offers it. The
 * server sends that one as a flag, since apps that predate it take a card with an unknown answer for
 * a question.
 */
export function approvalCardActions({
  actions,
  forTask,
}: Pick<AskBlock, "actions" | "forTask">): AskBlock["actions"] {
  if (forTask !== "offered") return actions;
  return actions?.flatMap((action) =>
    action.id === "allow"
      ? [action, { id: ALLOW_FOR_TASK_ANSWER, label: ALLOW_FOR_TASK_LABEL }]
      : [action],
  );
}

/**
 * The answers an approval card offers in the menu beside its title rather than as buttons: Always
 * allow on a routine or beside the narrower "Allow for this task", and every site on a fetch.
 */
export function approvalMenuAnswers(block: {
  routineUpdate?: unknown;
  anySite?: boolean;
  forTask?: AskBlock["forTask"];
  actions?: ReadonlyArray<{ id: string }>;
}): string[] {
  if (!block.actions?.some((action) => action.id === "always")) return [];
  return [
    ...(block.routineUpdate || block.forTask === "offered" ? ["always"] : []),
    ...(block.anySite ? [ALLOW_ANY_SITE_ANSWER] : []),
  ];
}
