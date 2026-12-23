import { redactSecrets } from "@rakazo/core";

/** On the card of a call that was only checked against the person's rules. */
export const RULES_UNCHECKED_REASON = "Your rules could not be checked.";
export const RULE_MAY_BREAK_REASON = "This may break one of your rules.";

/** The card's first line for a broken rule; without its words where the chat may not show them. */
export function brokenRuleLine(rule: string | undefined, secrets: string[]): string {
  return rule ? `Breaks your rule: ${redactSecrets(rule, secrets)}` : "Breaks one of your rules.";
}
