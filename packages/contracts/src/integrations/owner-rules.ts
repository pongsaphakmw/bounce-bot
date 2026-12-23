import * as z from "zod";
import { Id, IsoDate } from "../ids.js";

/** Every rule goes with each prompt and each check, so one person keeps at most this many per bot. */
export const OWNER_RULES_MAX = 20;
export const OWNER_RULE_MAX_LENGTH = 200;
/** How much of the message a rule came from is kept beside it. */
export const OWNER_RULE_WORDS_MAX_LENGTH = 400;

/** A lasting limit a person set for one bot's actions, with the words of theirs it came from. */
export const OwnerRuleSchema = z.object({
  id: Id,
  botId: Id,
  botName: z.string(),
  rule: z.string(),
  words: z.string(),
  createdAt: IsoDate,
});
export type OwnerRule = z.infer<typeof OwnerRuleSchema>;
