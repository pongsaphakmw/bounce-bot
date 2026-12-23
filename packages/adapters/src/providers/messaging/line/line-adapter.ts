import { deadlineSignal } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChatInstance,
  FormattedContent,
  RawMessage,
  ThreadInfo,
  WebhookOptions,
} from "chat";
import {
  Message,
  NotImplementedError,
  paragraph,
  root,
  stringifyMarkdown,
  text as textNode,
} from "chat";
import { asRecord, stringField } from "../../../messaging/messaging-platform-descriptor.js";
import type { LineApiConfig } from "./line-api.js";
import { LineApi, LineApiError, verifyLineSignature } from "./line-api.js";
import { linePlainText } from "./line-text.js";

/**
 * LINE says to use a reply token within one minute of the webhook, and may shorten that without
 * notice; a redelivered one stops working 20 minutes after its event.
 */
const REPLY_TOKEN_MS = 50_000;
const REDELIVERED_TOKEN_MS = 20 * 60_000;
/** Bounds what strangers can make the process remember. */
const REMEMBERED_PEOPLE = 1_000;
const PROFILE_LOOKUP_MS = 1_000;
const ADDRESS_LOOKUP_MS = 10_000;

export interface LineAdapterConfig extends LineApiConfig {
  channelSecret: string;
  mediaMaxBytes: number;
  now?: () => number;
}

interface ReplyToken {
  value: string;
  expiresAt: number;
  eventAt: number;
}

/**
 * Chat SDK adapter for the LINE Messaging API. Direct chats only: LINE leaves out who wrote a
 * group message for some people, so group rules cannot hold there.
 */
export class LineAdapter implements Adapter<{ userId: string }, unknown> {
  readonly name = "line";
  readonly userName = "rakazo";
  /** The public "@…" id, once LINE has told it. */
  address: string | undefined;

  private chat: ChatInstance | null = null;
  private readonly api: LineApi;
  /**
   * The latest reply token from each person, held in this process only: a reply sent from another
   * process, or too late, is pushed instead.
   */
  private readonly replyTokens = new Map<string, ReplyToken>();
  private readonly names = new Map<string, string>();

  constructor(private readonly config: LineAdapterConfig) {
    this.api = new LineApi(config);
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
  }

  async resolveAddress(signal?: AbortSignal): Promise<string | undefined> {
    this.address ??= await this.api.basicId(deadlineSignal(ADDRESS_LOOKUP_MS, signal));
    return this.address;
  }

  encodeThreadId({ userId }: { userId: string }): string {
    return `${this.name}:${userId}`;
  }

  decodeThreadId(threadId: string): { userId: string } {
    const prefix = `${this.name}:`;
    const userId = threadId.startsWith(prefix) ? threadId.slice(prefix.length) : "";
    if (!userId) throw new Error(`Invalid LINE thread ID: ${threadId}`);
    return { userId };
  }

  isDM(): boolean {
    return true;
  }

  channelIdFromThreadId(threadId: string): string {
    return threadId;
  }

  renderFormatted(content: FormattedContent): string {
    return linePlainText(stringifyMarkdown(content));
  }

  async openDM(userId: string): Promise<string> {
    return this.encodeThreadId({ userId });
  }

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const rawBody = await request.text();
    const signature = request.headers.get("x-line-signature");
    if (!verifyLineSignature(rawBody, signature, this.config.channelSecret)) {
      return new Response("Invalid LINE webhook signature", { status: 401 });
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    const events = asRecord(body)?.events;
    if (!this.chat || !Array.isArray(events)) return new Response("OK", { status: 200 });
    // Names are looked up before anything is processed, so events keep the order they came in.
    const messages: Message[] = [];
    for (const raw of events) {
      const message = await this.readEvent(raw);
      if (message) messages.push(message);
    }
    for (const message of messages) {
      this.chat.processMessage(this, message.threadId, async () => message, options);
    }
    return new Response("OK", { status: 200 });
  }

  /** A person's direct message as the Chat SDK takes it; null for every other event. */
  private async readEvent(raw: unknown): Promise<Message | null> {
    const event = asRecord(raw);
    const source = asRecord(event?.source);
    const message = asRecord(event?.message);
    // "standby" means another module is answering, and no message may be sent.
    if (event?.type !== "message" || event.mode === "standby") return null;
    if (!source || source.type !== "user" || !message) return null;
    const userId = stringField(source, "userId");
    const id = stringField(message, "id");
    if (!userId || !id) return null;
    const timestamp = typeof event.timestamp === "number" ? event.timestamp : this.now();
    this.rememberReplyToken(userId, event, timestamp);
    const text = message.type === "text" ? (stringField(message, "text") ?? "") : "";
    const attachments = this.attachments(id, message);
    // Stickers and locations carry nothing the bot can take.
    if (!text && attachments.length === 0) return null;
    const name = await this.displayName(userId);
    return new Message({
      id,
      threadId: this.encodeThreadId({ userId }),
      text,
      formatted: root(text ? [paragraph([textNode(text)])] : []),
      raw,
      author: { userId, userName: name, fullName: name, isBot: false, isMe: false },
      metadata: { dateSent: new Date(timestamp), edited: false },
      attachments,
    });
  }

  private attachments(id: string, message: Record<string, unknown>): Attachment[] {
    const kinds = {
      image: { type: "image", name: "photo.jpg", mimeType: "image/jpeg" },
      video: { type: "video", name: "video.mp4", mimeType: "video/mp4" },
      audio: { type: "audio", name: "audio.m4a", mimeType: "audio/mp4" },
      file: { type: "file", name: stringField(message, "fileName") ?? "file" },
    } as const;
    const kind = kinds[message.type as keyof typeof kinds];
    if (!kind) return [];
    const provider = asRecord(message.contentProvider);
    // Content hosted elsewhere is only an address, which LINE cannot serve.
    if (provider?.type === "external") {
      const url = stringField(provider, "originalContentUrl");
      return url ? [{ ...kind, url }] : [];
    }
    const size = typeof message.fileSize === "number" ? message.fileSize : undefined;
    return [
      {
        ...kind,
        ...(size !== undefined ? { size } : {}),
        fetchData: () => this.api.content(id, this.config.mediaMaxBytes),
      },
    ];
  }

  private async displayName(userId: string): Promise<string> {
    const known = this.names.get(userId);
    if (known) return known;
    try {
      const name = await this.api.profileName(userId, deadlineSignal(PROFILE_LOOKUP_MS));
      if (name) {
        remember(this.names, userId, name);
        return name;
      }
    } catch (error) {
      getLogger().warn("could not read a LINE profile", { error });
    }
    return userId;
  }

  private rememberReplyToken(
    userId: string,
    event: Record<string, unknown>,
    eventAt: number,
  ): void {
    const value = stringField(event, "replyToken");
    if (!value) return;
    // A redelivery of an older event must not replace the token of a newer one.
    const held = this.replyTokens.get(userId);
    if (held && held.eventAt > eventAt) return;
    const redelivered = asRecord(event.deliveryContext)?.isRedelivery === true;
    const expiresAt = Math.min(
      this.now() + REPLY_TOKEN_MS,
      redelivered ? eventAt + REDELIVERED_TOKEN_MS : Number.POSITIVE_INFINITY,
    );
    remember(this.replyTokens, userId, { value, expiresAt, eventAt });
  }

  /** Removed as it is read, so two sends can never use one token. */
  private takeReplyToken(userId: string): string | undefined {
    const held = this.replyTokens.get(userId);
    this.replyTokens.delete(userId);
    return held && held.expiresAt > this.now() ? held.value : undefined;
  }

  private now(): number {
    return this.config.now?.() ?? Date.now();
  }

  /**
   * One text message: as a free reply while the person's token is usable, else as a push, which
   * counts against the account's monthly messages.
   */
  async postOnce(
    threadId: string,
    message: string | { markdown: string },
    idempotencyKey?: string,
  ): Promise<{ id: string }> {
    const { userId } = this.decodeThreadId(threadId);
    const text = typeof message === "string" ? message : linePlainText(message.markdown);
    if (!text.trim()) throw new LineApiError("LINE message text cannot be empty", 400);
    const token = this.takeReplyToken(userId);
    if (token) {
      try {
        return { id: await this.api.reply(token, text) };
      } catch (error) {
        // A spent or expired token is refused with 400, and nothing was sent.
        if (!(error instanceof LineApiError) || error.status !== 400) throw error;
      }
    }
    return { id: await this.api.push(userId, text, idempotencyKey) };
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<unknown>> {
    const body =
      typeof message === "string"
        ? message
        : "markdown" in message && typeof message.markdown === "string"
          ? { markdown: message.markdown }
          : "raw" in message && typeof message.raw === "string"
            ? message.raw
            : "";
    const sent = await this.postOnce(threadId, body);
    return { id: sent.id, threadId, raw: sent };
  }

  async startTyping(threadId: string): Promise<void> {
    await this.api.startLoading(this.decodeThreadId(threadId).userId);
  }

  async editMessage(): Promise<RawMessage<unknown>> {
    throw new NotImplementedError("LINE does not edit messages");
  }

  async deleteMessage(): Promise<void> {
    throw new NotImplementedError("LINE does not delete messages");
  }

  async addReaction(): Promise<void> {
    throw new NotImplementedError("LINE bots cannot react to messages");
  }

  async removeReaction(): Promise<void> {
    throw new NotImplementedError("LINE bots cannot react to messages");
  }

  async fetchMessages() {
    return { messages: [] };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    return { id: threadId, channelId: threadId, isDM: true, metadata: {} };
  }

  parseMessage(_raw: unknown): Message<unknown> {
    throw new NotImplementedError("LINE events are parsed in handleWebhook");
  }
}

/** Insert or refresh, dropping the oldest entry past the cap. */
function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > REMEMBERED_PEOPLE) map.delete(map.keys().next().value!);
}
