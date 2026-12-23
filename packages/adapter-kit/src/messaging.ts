import type { AdapterContext } from "./types.js";

export type MessagingReceipt = "typing" | "reaction";

export interface MessagingCapabilities {
  direct: boolean;
  groups: boolean;
  receipt: MessagingReceipt | null;
  /** Sends image and file attachments. Absent means replies go out as text only. */
  files?: boolean;
  /**
   * Keeps unsolicited DMs (bot-to-bot notices, connection invites/confirmations) in Rakazo,
   * sending only replies to customer-initiated turns.
   */
  replyOnly?: boolean;
  /** Shows a reply inside a thread in its parent channel too. */
  broadcastReply?: boolean;
  /** Resolves a link that opens one message of a conversation. */
  messageLinks?: boolean;
  /** Deletes a message this bot posted. */
  deleteOwnMessage?: boolean;
  /**
   * Shows an approval with buttons in a 1:1 chat, says who pressed one, and takes the buttons away
   * again (`postApproval`, `settleApproval`, `answerPress` and the `approval_press` event).
   */
  approvalButtons?: boolean;
}

/**
 * What one platform accepts outbound. The platform that owns a limit declares it here, so shared
 * code never branches on a provider id.
 */
export interface MessagingOutbound {
  /** Renders the app's markdown as this platform's own formatting. */
  markdown?: boolean;
  /** Splits a body longer than the platform's limit into the payloads it accepts. */
  split?(body: string): string[];
  /** Largest attachment accepted in one message; a larger one is refused before sending. */
  attachmentLimitBytes?: number;
  /** Shows an image this size or smaller inline as a photo, for these content types. */
  photo?: { maxBytes: number; types: ReadonlySet<string> };
  /**
   * Free-form direct replies must stay within this many milliseconds of the customer's latest
   * eligible inbound message (for example WhatsApp's 24-hour customer service window).
   */
  windowMs?: number;
}

/** One messaging platform behind the chat surface (sendblue, slack, …). */
export interface MessagingPlatformDescriptor {
  provider: string;
  outbound?: MessagingOutbound;
  capabilities: MessagingCapabilities;
  /** The line people message to reach this deployment (a phone number), when it has one. */
  address?: string;
}

/** Send into an existing conversation, addressed by its opaque thread id. */
export interface MessagingSendRequest {
  threadId: string;
  body: string;
  /** Stable key so retries of the same logical send can be deduped upstream. */
  idempotencyKey?: string;
  /** A file to post as this message; only sent to platforms with the `files` capability. */
  attachment?: MessagingOutboundAttachment;
  /** Also show this thread reply in its parent channel; needs `broadcastReply`. */
  broadcastToChannel?: boolean;
}

/** An outbound file, already read from the artifact store. */
export interface MessagingOutboundAttachment {
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export interface MessagingSendResult {
  handle: string;
  /** Actual delivery protocol reported at API acceptance when known (iMessage, RCS, SMS). */
  transport?: string;
}

/**
 * An approval as a 1:1 chat shows it. Only `heading` and `footer` are the product's own words.
 * `request` may hold text anyone wrote, so a platform shows it exactly as given and visibly apart
 * from them: no formatting, no links, no mentions.
 */
export interface MessagingApprovalMessage {
  threadId: string;
  heading: string;
  request?: string;
  footer?: string;
}

interface MessagingApprovalButton {
  label: string;
  /** Up to 64 bytes of URL-safe text that mean nothing by themselves; a press brings them back. */
  reference: string;
  tone: "allow" | "deny";
}

export interface MessagingApprovalPost extends MessagingApprovalMessage {
  buttons: MessagingApprovalButton[];
}

/**
 * A verified press on a button `postApproval` sent. Every field comes from the platform, not the
 * person: who pressed, and which message in which chat they pressed it on.
 */
export interface MessagingApprovalPress {
  type: "approval_press";
  provider: string;
  /** Names this press in `answerPress`. */
  pressId: string;
  reference: string;
  /** The presser's address, as inbound messages from them carry it in `from`. */
  from: string;
  /** The chat the pressed message is in, and that message, as `postApproval` returned it. */
  threadId: string;
  handle: string;
}

/** Approvals with buttons, on a surface with a platform that declares `approvalButtons`. */
export interface MessagingApprovalSurface {
  /**
   * Posts an approval with its buttons. Null when this chat cannot show it whole with buttons, in
   * which case nothing was sent.
   */
  postApproval?(
    post: MessagingApprovalPost,
    context: AdapterContext,
  ): Promise<MessagingSendResult | null>;
  /**
   * Rewrites an approval `postApproval` sent, without buttons. A message that can no longer be
   * changed counts as done; only a failure worth retrying throws.
   */
  settleApproval?(
    message: MessagingApprovalMessage & { handle: string },
    context: AdapterContext,
  ): Promise<void>;
  /** Tells the person who pressed a button, and only them, what came of it, in a short line. */
  answerPress?(
    press: { provider: string; pressId: string; text: string },
    context: AdapterContext,
  ): Promise<void>;
}

/** Provider-neutral inbound message after platform webhook parsing. */
export type TeamChatMessageKind = "direct" | "mention" | "ambient";

export interface MessagingInboundMessage {
  type: "message";
  provider: string;
  /** Per-message transport when one provider spans multiple networks (for example SMS vs RCS). */
  transport?: string;
  /** Provider message id; drives replay-safe client nonces downstream. */
  handle: string;
  /** Provider-reported message timestamp, when supplied; prevents delayed replays extending windows. */
  sentAt?: Date;
  /** Opaque conversation id — pass back to sendToThread to reply. */
  threadId: string;
  /** True for a 1:1 conversation with the deployment's line/bot. */
  isDirect: boolean;
  /** Sender address within the provider (E.164, Slack user id, …). */
  from: string;
  /** Sender display name when the platform provides one. */
  fromLabel: string | null;
  /** Group/channel display name; null for DMs or when unknown. */
  channelName: string | null;
  /** Group roster addresses when the platform reports them; often empty. */
  participants: string[];
  /**
   * When the platform says this roster was current, when it reports a time for
   * the event; a roster older than the newest one already processed for the
   * channel changes no membership.
   */
  rosterAt?: Date;
  /**
   * Member departures this event reports one at a time (Telegram service
   * messages on a platform that sends no roster): addresses that left or were
   * removed, plus our own bot leaving, which ends every membership because
   * nothing more can be delivered to that channel.
   */
  departures?: { addresses: string[]; botLeft: boolean };
  content: string;
  mediaUrl: string | null;
  /** Files the platform only serves to the bot's credentials (Slack url_private, …). */
  attachments?: MessagingInboundAttachment[];
  /** The platform reports that this group message @-mentions the bot. */
  mentionsBot?: boolean;
  /** An edit of a message already delivered, sent on because it newly @-mentions the bot. */
  editId?: string;
  /** Team-room workspace/team id when the platform reports one (Slack team_id, …). */
  workspaceId?: string;
  /** Trusted installation owner, attached only after webhook verification. */
  installationId?: string;
  installationSpaceId?: string;
  installationBotId?: string;
  /** Present on user-owned personal connections; limits linking and intake to that owner. */
  installationUserId?: string;
  /** Stable conversation key within the workspace (channel id, DM key, …). */
  conversationKey?: string;
  /** How this message should engage the team-chat bot. */
  kind?: TeamChatMessageKind;
  /** Provider thread id for in-channel replies (Slack thread_ts); null for channel root. */
  replyThreadId?: string | null;
  senderIsBot?: boolean;
  /** Display names for room participants when the platform reports them. */
  participantNames?: string[];
}

/** An inbound file whose bytes are fetched with the platform's own credentials. */
export interface MessagingInboundAttachment {
  name: string;
  mimeType: string;
  /** Size the platform reported, when known. */
  size?: number;
  fetch: () => Promise<Uint8Array>;
}

/** Provider-neutral inbound team/external room message for TeamChatBridge. */
export interface TeamChatInboundMessage {
  editId?: string;
  eventId: string;
  workspaceId: string;
  kind: TeamChatMessageKind;
  conversationType?: "im" | "channel" | "group" | "mpim";
  conversationKey: string;
  /** Messaging threadId used with sendToThread. */
  conversationId: string;
  conversationName?: string;
  participantNames?: string[];
  replyThreadId: string | null;
  senderId: string;
  senderName: string;
  senderIsBot?: boolean;
  content: string;
  attachments?: MessagingInboundAttachment[];
}

export interface TeamChatSendRequest {
  conversationId: string;
  replyThreadId: string | null;
  content: string;
  idempotencyKey?: string;
}

export interface TeamChatSendResult {
  handle: string;
}

/** Provider-neutral outbound delivery status after platform webhook parsing. */
export interface MessagingOutboundStatus {
  type: "status";
  provider: string;
  handle: string;
  status: string;
  /** Actual transport reported on delivery or failure when known (iMessage, RCS, SMS). */
  transport?: string;
  /** Machine-readable vendor error code on failure; never prose or message content. */
  errorCode?: string;
}

export type MessagingInboundEvent =
  | MessagingInboundMessage
  | MessagingOutboundStatus
  | MessagingApprovalPress;
