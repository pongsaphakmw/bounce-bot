import type { Prisma } from "@rakazo/db";

/** One conversation's queue: a person's direct messages, or one provider thread. */
export type OutboundLane = { identityId: string } | { identityId: null; threadId: string };

/**
 * Every writer and sender of one conversation serializes here: on the person's messaging
 * identity or the group's channel row, which the previous release locks too, and on an advisory
 * lock for threads with no such row (team chat). Always in that order.
 */
export async function lockLane(tx: Prisma.TransactionClient, lane: OutboundLane): Promise<Date> {
  if (lane.identityId === null)
    await tx.$queryRaw`SELECT id FROM messaging_channels WHERE "threadId" = ${lane.threadId} FOR UPDATE`;
  else
    await tx.$queryRaw`SELECT id FROM messaging_identities WHERE id = ${lane.identityId} FOR UPDATE`;
  // Stop receipts must use the same clock as inbound arrivals, even across different hosts.
  const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS "now"
    FROM pg_advisory_xact_lock(hashtextextended(${`messaging_outbound:${laneKey(lane)}`}, 0))`;
  return now;
}

export function laneKey(lane: OutboundLane): string {
  return lane.identityId === null ? `thread:${lane.threadId}` : `dm:${lane.identityId}`;
}

export function laneWhere(lane: OutboundLane): Prisma.MessagingOutboundWhereInput {
  return lane.identityId === null
    ? { identityId: null, threadId: lane.threadId }
    : { identityId: lane.identityId };
}

export function laneOf(row: {
  identityId: string | null;
  threadId: string | null;
}): OutboundLane | null {
  if (row.identityId) return { identityId: row.identityId };
  if (row.threadId) return { identityId: null, threadId: row.threadId };
  return null;
}
