import * as z from "zod";
import type { ChatAlert } from "../threads/thread.js";

/** Where a browser gets notifications with the page closed, as its push subscription gives it. */
export const WebPushSubscriptionSchema = z.object({
  /** The push service's address for this browser. */
  endpoint: z.url({ protocol: /^https$/ }).max(2048),
  /** The browser's public key, 65 bytes as base64url. */
  p256dh: z.string().regex(/^[\w-]{87}$/),
  /** The browser's shared secret, 16 bytes as base64url. */
  auth: z.string().regex(/^[\w-]{22}$/),
});
export type WebPushSubscription = z.infer<typeof WebPushSubscriptionSchema>;

/** What a push hands the web app's service worker: what to show and which chat a tap opens. */
export type WebPushMessage = Omit<ChatAlert, "spaceId"> & {
  spaceId?: string;
  messageId?: string;
  /** Unread chats, for the app icon. */
  badge?: number;
};
