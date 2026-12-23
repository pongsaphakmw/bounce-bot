import type {
  MessagingApprovalMessage,
  MessagingApprovalPost,
  MessagingApprovalPress,
} from "@rakazo/adapter-kit";

/**
 * How one platform shows an approval with buttons (see the same calls on `MessagingSurface`).
 * Thread ids and handles are the platform adapter's own.
 */
export interface PlatformApprovals {
  /** Null when the platform would not show it whole, with buttons, in a 1:1 chat. */
  post(post: MessagingApprovalPost, signal: AbortSignal): Promise<{ handle: string } | null>;
  settle(
    message: MessagingApprovalMessage & { handle: string },
    signal: AbortSignal,
  ): Promise<void>;
  answer(pressId: string, text: string, signal: AbortSignal): Promise<void>;
  /** Registers who hears of each press the platform delivered and the adapter verified. */
  onPress(sink: (press: Omit<MessagingApprovalPress, "type" | "provider">) => Promise<void>): void;
}
