/** `connect:{requesterBotId}:{targetBotId}`: agent-connection approval DMs. */
export function connectInvitePair(
  idempotencyKey: string,
): { requesterBotId: string; targetBotId: string } | null {
  const match = /^connect:([^:]+):([^:]+)$/.exec(idempotencyKey);
  if (!match) return null;
  return { requesterBotId: match[1]!, targetBotId: match[2]! };
}

/** Outbox keys for unsolicited DMs that reply-only platforms keep inside Rakazo. */
export function isUnsolicitedDirectKey(idempotencyKey: string): boolean {
  return (
    idempotencyKey.startsWith("routine:") ||
    idempotencyKey.startsWith("connect:") ||
    idempotencyKey.startsWith("command:connected:") ||
    idempotencyKey.startsWith("invite:")
  );
}
