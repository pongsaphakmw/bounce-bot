import type { DescribeOutcome } from "@rakazo/adapter-kit";
import * as z from "zod";

const Email = z.email();
const Recipients = z.union([Email.transform((address) => [address]), z.array(Email)]);
const Any = z.unknown().optional();

// Strict: an argument not listed here may add a recipient, a file or a second thing done.
const EmailArguments = z.strictObject({
  to: Recipients,
  cc: Recipients.optional(),
  bcc: Recipients.optional(),
  attachments: z.tuple([]).optional(),
  user_id: z.literal("me").optional(),
  subject: Any,
  body: Any,
  is_html: Any,
  thread_id: Any,
});
// A channel given by its id is one the reader could not recognise.
const SlackArguments = z.strictObject({
  channel: z.string().regex(/^#\S+$/),
  text: Any,
  thread_ts: Any,
});
const PostArguments = z.strictObject({ text: Any, reply_in_reply_to_tweet_id: Any });

function sendEmail(recipientKey: "recipient_email" | "to_email"): DescribeOutcome {
  return ({ [recipientKey]: named, to = named, ...rest }) => {
    // With both names set, which one the service reads is its own choice.
    if (named !== undefined && named !== to) return undefined;
    const { data } = EmailArguments.safeParse({ ...rest, to });
    const everyone = data && [...data.to, ...(data.cc ?? []), ...(data.bcc ?? [])];
    return everyone && { kind: "send_email", to: [...new Set(everyone)], count: 1 };
  };
}

/** Exact action names, as for the drafts: nothing is read from what an action is called. */
export const composioOutcomes: Readonly<Record<string, DescribeOutcome>> = {
  GMAIL_SEND_EMAIL: sendEmail("recipient_email"),
  OUTLOOK_SEND_EMAIL: sendEmail("to_email"),
  SLACK_SEND_MESSAGE(args) {
    const { data } = SlackArguments.safeParse(args);
    return data && { kind: "send_message", app: "Slack", to: [data.channel], count: 1 };
  },
  TWITTER_CREATION_OF_A_POST: (args) =>
    PostArguments.safeParse(args).success
      ? { kind: "publish_post", app: "X", count: 1 }
      : undefined,
};

export function composioOutcome(toolName: string): DescribeOutcome | undefined {
  return Object.hasOwn(composioOutcomes, toolName) ? composioOutcomes[toolName] : undefined;
}
