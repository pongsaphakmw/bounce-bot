import * as z from "zod";
import { FEEDBACK_KINDS } from "../bots/builtin-tools.js";

/** Longer names are cut with "…", so the whole one is read in the card's detail. */
export const APPROVAL_OUTCOME_NAME_MAX = 100;

/** Plain text on one line, never Markdown: it may hold what a model or a stranger wrote. */
const Name = z
  .string()
  .min(1)
  .max(APPROVAL_OUTCOME_NAME_MAX + 1);
const Names = z.array(Name).min(1).max(100);
const Count = z.number().int().positive();

/** A whole day, or a wall-clock time in the zone beside it. */
const Moment = z.union([
  z.iso.date(),
  z.iso.datetime({ local: true, precision: -1 }).regex(/\d$/, "Use a time with no offset."),
]);
const When = z.object({
  start: Moment,
  /** Only when it ends on a later day. */
  end: Moment.optional(),
  timeZone: z.string().max(100).optional(),
});
export type ApprovalOutcomeTime = z.infer<typeof When>;

/** What a call does, as values each app words in the reader's language. */
const ApprovalOutcomeAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("send_email"), to: Names, count: Count }),
  z.object({ kind: z.literal("draft_email"), to: Names }),
  z.object({ kind: z.literal("delete_email"), count: Count }),
  z.object({ kind: z.literal("claim_email_name"), name: Name }),
  z.object({ kind: z.literal("send_message"), app: Name, to: Names, count: Count }),
  z.object({ kind: z.literal("publish_post"), app: Name, count: Count }),
  z.object({
    kind: z.literal("create_event"),
    title: Name,
    when: When,
    repeats: z.literal(true).optional(),
    guests: Names.optional(),
  }),
  z.object({ kind: z.literal("create_reminder"), title: Name, when: When.optional() }),
  z.object({ kind: z.literal("create_note"), title: Name }),
  z.object({
    kind: z.literal("delete"),
    what: z.enum(["credential", "shared_memory", "skill", "mcp_server"]),
    name: Name,
  }),
  z.object({ kind: z.literal("archive_bot"), name: Name }),
  z.object({ kind: z.literal("request_site"), site: Name, credential: Name }),
  z.object({ kind: z.literal("create_media"), media: z.enum(["image", "video"]) }),
  z.object({ kind: z.literal("start_coding_agent"), repository: Name.optional() }),
  z.object({ kind: z.literal("send_feedback"), report: z.enum(FEEDBACK_KINDS) }),
]);
export type ApprovalOutcomeAction = z.infer<typeof ApprovalOutcomeAction>;

/**
 * What approving a card does. Set only when the call's own arguments settle the action, its
 * target and its count; otherwise the card is titled by its tool.
 */
export const ApprovalCardOutcome = z.object({
  action: ApprovalOutcomeAction,
  /** A connected app's tool, in words. Always allow covers the tool, not only this call. */
  tool: z.string().optional(),
  /** Our own code knows that nothing brings the thing back. */
  permanent: z.literal(true).optional(),
});
export type ApprovalCardOutcome = z.infer<typeof ApprovalCardOutcome>;
