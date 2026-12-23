import type { MessageBlock } from "@rakazo/contracts";
import { ALLOW_ANY_SITE_ANSWER, outgoingDraftAnswer } from "@rakazo/contracts";
import { REDACTED_MARKER } from "../messages/events.js";
import { isApprovalAskBlock } from "../runs/action-approval.js";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/** The words around an approval a linked chat app shows with buttons, and what a press answers. */
export const CHAT_APP_APPROVAL_HEADING = "Approval needed";
export const CHAT_APP_ALLOW_LABEL = "Allow once";
export const CHAT_APP_DENY_LABEL = "Deny";
export const CHAT_APP_PRESS_ALLOWED = "Allowed once";
export const CHAT_APP_PRESS_DENIED = "Denied";
export const CHAT_APP_PRESS_REFUSED = "Answer this in the app.";
export const CHAT_APP_PRESS_FAILED =
  "That did not go through. Try again, or answer this in the app.";

/** Where else the approval can be answered, like the note of an ask without buttons. */
export function chatAppApprovalNote(appUrl?: string): string {
  return appUrl ? `Or answer in the app: ${appUrl}` : "(Or answer in the app.)";
}

/**
 * Text that shows as nothing, or reorders what is around it, so the person would read something
 * other than what runs: control, format, unassigned and default-ignorable characters, separators
 * and the blank braille cell. A variation selector after an emoji only picks its style.
 */
const HIDDEN_TEXT =
  /(?!\n|\t|\uFE0E|\uFE0F)(?:\p{C}|\p{Default_Ignorable_Code_Point}|\p{Zl}|\p{Zp}|\u2800)/u;
/** Space enough to push the rest of a request out of sight. */
const BLANK_STRETCH = /[^\S\n]{16,}|(?:\n[^\S\n]*){4,}/;

/**
 * Everything an approval asks for, as plain text a linked chat app can show, or undefined when it
 * has to be read in the app. The card says whether its own text is the whole request; this adds
 * what plain text cannot show.
 */
export function chatAppApprovalRequest(block: MessageBlock): string | undefined {
  if (block.kind !== "ask" || !block.chatAppMayAnswer || !isApprovalAskBlock(block))
    return undefined;
  const request = [block.text, block.detail, draftText(block)]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join("\n")
    .replaceAll("\r\n", "\n");
  if (!request || request.includes(REDACTED_MARKER)) return undefined;
  return HIDDEN_TEXT.test(request) || BLANK_STRETCH.test(request) ? undefined : request;
}

function draftText({ outgoingDraft }: AskBlock): string | undefined {
  if (!outgoingDraft) return undefined;
  const { values, replyLink } = outgoingDraft;
  const fields =
    values.kind === "post"
      ? values.replyTo && [`Reply to: ${replyLink ?? values.replyTo}`]
      : [`To: ${values.to}`, ...(values.kind === "email" ? [`Subject: ${values.subject}`] : [])];
  return [...(fields ? [...fields, ""] : []), values.body].join("\n");
}

/** What the card's own button sends for "allow": a draft goes with the exact values it shows. */
export function chatAppAllowAnswer({ outgoingDraft }: AskBlock): string {
  return outgoingDraft ? outgoingDraftAnswer(outgoingDraft.values) : "allow";
}

/** How an approval that no longer waits ended, as its message in the chat app says it. */
export function chatAppApprovalEnding(block: MessageBlock | undefined): string {
  if (block?.kind !== "ask" || block.status !== "answered") return "No longer waiting";
  if (block.expired) return "Expired";
  if (block.answer === "deny") return CHAT_APP_PRESS_DENIED;
  if (block.forTask === "allowed") return "Allowed for this task";
  return block.answer === "always" || block.answer === ALLOW_ANY_SITE_ANSWER
    ? "Always allowed"
    : CHAT_APP_PRESS_ALLOWED;
}

/** What a press learns when the approval ended before it. */
export function chatAppLateAnswer(block: MessageBlock | undefined): string {
  const ending = chatAppApprovalEnding(block);
  return block?.kind === "ask" && block.status === "answered" && !block.expired
    ? `Already answered: ${ending}`
    : ending;
}
