import type { WriteReadBack } from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";

const DAY_MS = 86_400_000;
/** A full page may leave out a match, so it settles nothing. */
const PAGE_SIZE = 50;
const ADDRESS = /^[^\s,;<>"]+@[^\s,;<>"]+$/;

/** An executed action's own data, inside the connector's result. */
function actionData(result: unknown): Record<string, unknown> {
  return isRecord(result) && isRecord(result.data) ? result.data : {};
}

function messageId(result: unknown): string | undefined {
  const id = actionData(result).messageId;
  return typeof id === "string" && id ? id : undefined;
}

/** The single address in `a@b` or `Name <a@b>`; undefined for a list or anything else. */
function address(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const bare = (/<([^<>]+)>\s*$/.exec(value)?.[1] ?? value).trim().toLowerCase();
  return ADDRESS.test(bare) ? bare : undefined;
}

const recipient = (write: Record<string, unknown>) => address(write.recipient_email || write.to);

/**
 * An id the mailbox just gave is its own key for the email, so an email it does not have under
 * that id is not there. Its search can show a new email late, so finding none settles nothing.
 */
const gmailSend: WriteReadBack = {
  tool: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  args(_write, answer) {
    const id = messageId(answer);
    return id ? { message_id: id, format: "minimal" } : undefined;
  },
  there: (read, _write, answer) => messageId(read) === messageId(answer) || undefined,
  lost: {
    tool: "GMAIL_FETCH_EMAILS",
    args(write, since) {
      const to = recipient(write);
      if (!to || typeof write.subject !== "string" || !write.subject) return undefined;
      const days = Math.max(0, Math.ceil((Date.now() - since.getTime()) / DAY_MS)) + 1;
      return {
        query: `to:${to} newer_than:${days}d`,
        label_ids: ["SENT"],
        max_results: PAGE_SIZE,
      };
    },
    matches(read, write, since) {
      const { messages, nextPageToken } = actionData(read);
      if (!Array.isArray(messages) || messages.length >= PAGE_SIZE || nextPageToken)
        return undefined;
      // The mailbox may keep whole seconds only.
      const from = Math.floor(since.getTime() / 1000) * 1000;
      let count = 0;
      for (const message of messages) {
        const sentAt = isRecord(message) ? Number(message.internalDate ?? Number.NaN) : Number.NaN;
        if (!isRecord(message) || !Number.isFinite(sentAt) || typeof message.subject !== "string")
          return undefined;
        if (
          sentAt >= from &&
          message.subject === write.subject &&
          address(message.to) === recipient(write)
        )
          count += 1;
      }
      return count;
    },
  },
};

export function composioReadBack(toolName: string): WriteReadBack | undefined {
  return toolName === "GMAIL_SEND_EMAIL" ? gmailSend : undefined;
}
