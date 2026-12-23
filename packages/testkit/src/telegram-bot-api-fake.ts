type Button = { text: string; callback_data: string };
type Payload = {
  chat_id?: string | number;
  message_id?: number;
  text?: string;
  callback_query_id?: string;
  reply_markup?: { inline_keyboard?: Button[][] };
};

/** One message in a chat, as its last send or edit left it. */
export type TelegramChatMessage = {
  chatId: number;
  messageId: number;
  text: string;
  buttons: Button[];
};

/** A host that never resolves, so a call that misses the fake cannot reach the real Telegram. */
const ORIGIN = "https://telegram.invalid";

/** The Telegram Bot API at the network edge: the messages it was given, and nothing sent on. */
export class TelegramBotApiFake {
  readonly messages: TelegramChatMessage[] = [];
  /** What each presser was shown, by the press's id. */
  readonly pressAnswers = new Map<string, string | undefined>();
  /** Answers every edit with a server error. */
  failEdits = false;
  private readonly made: { method: string; payload: Payload }[] = [];
  private nextMessageId = 1_000;

  reset() {
    this.messages.length = 0;
    this.pressAnswers.clear();
    this.made.length = 0;
    this.failEdits = false;
  }

  calls(method: string) {
    return this.made.filter((call) => call.method === method);
  }

  textsTo(chatId: number) {
    return this.messages.filter((sent) => sent.chatId === chatId).map(({ text }) => text);
  }

  /**
   * Answers for Telegram in this process until the returned function is called, and leaves every
   * other host alone. Vitest's own stubs end with each test, while the API's work does not.
   */
  install(): () => void {
    const { fetch: next } = globalThis;
    const { TELEGRAM_API_BASE_URL: baseUrl } = process.env;
    process.env.TELEGRAM_API_BASE_URL = ORIGIN;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "api.telegram.org") throw new Error("A test called the real Telegram");
      if (url.origin !== ORIGIN) return next(input, init);
      const method = url.pathname.split("/").at(-1)!;
      const payload = (init?.body ? JSON.parse(String(init.body)) : {}) as Payload;
      this.made.push({ method, payload });
      return this.answer(method, payload);
    };
    return () => {
      globalThis.fetch = next;
      if (baseUrl === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = baseUrl;
    };
  }

  /** An update's message, typed by the person in their private chat with the bot. */
  privateMessage(chatId: number, text: string) {
    this.nextMessageId += 1;
    return {
      message_id: this.nextMessageId,
      date: Math.floor(Date.now() / 1_000),
      chat: { id: chatId, type: "private", first_name: "Ada" },
      from: { id: chatId, is_bot: false, first_name: "Ada" },
      text,
    };
  }

  private answer(method: string, payload: Payload): Response {
    const ok = (result: unknown) => Response.json({ ok: true, result });
    const refuse = (status: number, description: string) =>
      Response.json({ ok: false, error_code: status, description }, { status });
    const buttons = (payload.reply_markup?.inline_keyboard ?? []).flat();
    const text = payload.text ?? "";
    switch (method) {
      case "getMe":
        return ok({ id: 999, is_bot: true, first_name: "Test Bot", username: "testbot" });
      case "sendMessage": {
        this.nextMessageId += 1;
        const chatId = Number(payload.chat_id);
        const sent = { chatId, messageId: this.nextMessageId, text, buttons };
        this.messages.push(sent);
        return ok({
          message_id: sent.messageId,
          date: 1_700_000_000,
          chat: { id: chatId, type: "private" },
          from: { id: 999, is_bot: true, first_name: "Test Bot" },
          text,
        });
      }
      case "editMessageText": {
        if (this.failEdits) return refuse(500, "Internal Server Error");
        const sent = this.messages.find(
          (message) =>
            message.chatId === Number(payload.chat_id) && message.messageId === payload.message_id,
        );
        if (!sent) return refuse(400, "Bad Request: message to edit not found");
        Object.assign(sent, { text, buttons });
        return ok(true);
      }
      case "answerCallbackQuery":
        this.pressAnswers.set(payload.callback_query_id ?? "", payload.text);
        return ok(true);
      case "sendRichMessage":
        return refuse(404, "Not Found");
      default:
        return ok(true);
    }
  }
}
