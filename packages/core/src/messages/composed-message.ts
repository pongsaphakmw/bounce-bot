import { isCallClientNonce } from "../calls/call-nonce.js";

/** clientNonce prefix of a next step a person started from a card: its words are the bot's. */
export const NEXT_STEP_CLIENT_NONCE_PREFIX = "next-step:";
/** clientNonce prefix of a question an open page asked its bot in the person's name. */
export const PAGE_ASK_CLIENT_NONCE_PREFIX = "page-ask:";

/**
 * Whether a message sent in a person's name was typed by them, as far as its send tells: a card's
 * step and a page's question are someone else's words, and a call's are what the server heard.
 */
export function typedByAuthor(clientNonce: string | null | undefined): boolean {
  return !(
    clientNonce?.startsWith(NEXT_STEP_CLIENT_NONCE_PREFIX) ||
    clientNonce?.startsWith(PAGE_ASK_CLIENT_NONCE_PREFIX) ||
    isCallClientNonce(clientNonce)
  );
}
