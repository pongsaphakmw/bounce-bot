import { TelegramAdapter } from "@chat-adapter/telegram";
import type { MessagingApprovalMessage, MessagingApprovalPost } from "@rakazo/adapter-kit";
import type { PlatformApprovals } from "../../../messaging/platform-approvals.js";

/** Telegram caps a text message at 4096 UTF-16 units. */
export const TELEGRAM_TEXT_LIMIT = 4096;
/** An inline button's `callback_data` holds 1 to 64 bytes. */
const BUTTON_DATA_MAX_BYTES = 64;
/** What `answerCallbackQuery` can show. */
const PRESS_ANSWER_LIMIT = 200;

const BUTTON_STYLES = { allow: "success", deny: "danger" } as const;

type CallbackQuery = Parameters<TelegramAdapter["handleCallbackQuery"]>[0];
type WebhookOptions = Parameters<TelegramAdapter["handleCallbackQuery"]>[1];
type PressSink = Parameters<PlatformApprovals["onPress"]>[0];

/**
 * An approval's text and how Telegram is told to show it. The request sits in one preformatted
 * block, given by its place in the text rather than by markup, so nothing written in it can end
 * the block, become a link or a mention, or look like the lines around it.
 */
function telegramApproval({ heading, request, footer }: MessagingApprovalMessage) {
  const text = [heading, request, footer].filter(Boolean).join("\n\n");
  return {
    text,
    entities: [
      { type: "bold", offset: 0, length: heading.length },
      ...(request ? [{ type: "pre", offset: heading.length + 2, length: request.length }] : []),
    ],
    link_preview_options: { is_disabled: true },
  };
}

/** Whether Telegram refused a call for what it asked, so the same call never succeeds. */
function isRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    ["ValidationError", "PermissionError", "ResourceNotFoundError"].includes(error.name)
  );
}

/** Approvals with inline buttons, which the SDK only offers as formatted cards. */
export class TelegramApprovalAdapter extends TelegramAdapter {
  private pressSink: PressSink | undefined;

  readonly approvals: PlatformApprovals = {
    post: (post, signal) => this.postApproval(post, signal),
    settle: (message, signal) => this.settleApproval(message, signal),
    answer: async (pressId, text, signal) => {
      const answer = { callback_query_id: pressId, text: text.slice(0, PRESS_ANSWER_LIMIT) };
      await this.telegramFetch("answerCallbackQuery", answer, { signal });
    },
    onPress: (sink) => {
      this.pressSink = sink;
    },
  };

  private async postApproval(post: MessagingApprovalPost, signal: AbortSignal) {
    const message = telegramApproval(post);
    if (
      !this.isDM(post.threadId) ||
      message.text.length > TELEGRAM_TEXT_LIMIT ||
      post.buttons.some(({ reference }) => Buffer.byteLength(reference) > BUTTON_DATA_MAX_BYTES)
    )
      return null;
    const chat = this.resolveThreadId(post.threadId);
    const buttons = post.buttons.map(({ label, reference, tone }) => ({
      text: label,
      callback_data: reference,
      style: BUTTON_STYLES[tone],
    }));
    try {
      const sent = await this.telegramFetch<{ message_id: number }>(
        "sendMessage",
        {
          ...this.buildChatTargetParams(chat),
          ...message,
          reply_markup: { inline_keyboard: [buttons] },
        },
        { signal },
      );
      return { handle: this.encodeMessageId(chat.chatId, sent.message_id) };
    } catch (error) {
      // Refused as written, so nothing was sent: the caller has a plainer message for this.
      if (error instanceof Error && error.name === "ValidationError") return null;
      throw error;
    }
  }

  private async settleApproval(
    { handle, ...message }: MessagingApprovalMessage & { handle: string },
    signal: AbortSignal,
  ): Promise<void> {
    const { chatId } = this.resolveThreadId(message.threadId);
    const { messageId } = this.decodeCompositeMessageId(handle, chatId);
    const whole = telegramApproval(message);
    const { text, ...shown } =
      whole.text.length > TELEGRAM_TEXT_LIMIT
        ? telegramApproval({ ...message, request: undefined })
        : whole;
    try {
      await this.telegramFetch(
        "editMessageText",
        {
          chat_id: chatId,
          message_id: messageId,
          text,
          ...shown,
          reply_markup: { inline_keyboard: [] },
        },
        { signal },
      );
    } catch (error) {
      // Already changed, deleted, or in a chat that blocked the bot: there is nothing to retry.
      if (!isRefusal(error)) throw error;
    }
  }

  /**
   * The SDK acknowledges a press before anyone looked at it, which would tell the person nothing.
   * The sink answers it instead, with what came of it.
   */
  protected override handleCallbackQuery(query: CallbackQuery, options?: WebhookOptions) {
    const { message } = query;
    const chatId = message ? String(message.chat.id) : "";
    const press = {
      pressId: query.id,
      reference: query.data ?? "",
      from: String(query.from.id),
      threadId: message
        ? this.encodeThreadId({
            chatId,
            messageThreadId:
              message.is_topic_message === true ? message.message_thread_id : undefined,
            businessConnectionId: message.business_connection_id,
          })
        : "",
      handle: message ? this.encodeMessageId(chatId, message.message_id) : "",
    };
    const task = this.pressSink?.(press) ?? super.handleCallbackQuery(query, options);
    if (task) options?.waitUntil?.(task);
    return task;
  }
}
