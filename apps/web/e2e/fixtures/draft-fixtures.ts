import type { MessageBlock } from "@rakazo/contracts";

export const emailDraftAsk: Extract<MessageBlock, { kind: "ask" }> = {
  kind: "ask",
  text: "Gmail",
  approvalEffectId: "draft-effect",
  status: "pending",
  actions: [
    { id: "allow", label: "Send" },
    { id: "deny", label: "Discard" },
  ],
  outgoingDraft: {
    source: "Gmail",
    keys: { to: "recipient_email", subject: "subject", body: "body" },
    values: {
      kind: "email",
      to: "sam@example.test",
      subject: "Friday handoff",
      body: "Hi Sam,\n\nThe report is ready for review. Could you take a look before Friday?\n\nThanks!",
    },
  },
};

// A public reply: the card edits its words, never which post it answers.
export const postDraftAsk: MessageBlock = {
  kind: "ask",
  text: "X",
  approvalEffectId: "post-effect",
  status: "pending",
  actions: [
    { id: "allow", label: "Post" },
    { id: "deny", label: "Discard" },
  ],
  outgoingDraft: {
    source: "X",
    keys: { body: "text", replyTo: "reply_in_reply_to_tweet_id" },
    replyLink: "https://x.com/i/web/status/1900000000000000000",
    values: {
      kind: "post",
      replyTo: "1900000000000000000",
      body: "Thanks for trying the beta! The fix for exports ships on Friday.",
    },
  },
};

const approved = { status: "answered", answer: "allow" } as const;
const createEvent = (title: string): Extract<MessageBlock, { kind: "ask" }> => ({
  kind: "ask",
  text: `Create event ${title}?`,
  approvalEffectId: "event-effect",
  detail: `Summary: ${title}\nStart time: 2026-12-04T14:00:00`,
  actions: [
    { id: "allow", label: "Allow once" },
    { id: "always", label: "Always allow" },
    { id: "deny", label: "Deny" },
  ],
  ...approved,
});
const LONG_TITLE =
  "Design review with the workshop team about the sample room, the new chairs and the opening day";

/** Approved app writes after the item was read back: there, missing, and not checked. */
export const checkedAsks: MessageBlock[] = [
  { ...createEvent("Design review"), check: "found" },
  { ...createEvent("Design review"), check: "not_found" },
  createEvent("Design review"),
  { ...createEvent(LONG_TITLE), check: "not_found" },
  { ...createEvent(LONG_TITLE), check: "found", detail: undefined },
  { ...emailDraftAsk, ...approved, check: "found" },
  { ...emailDraftAsk, ...approved, check: "not_found" },
];
