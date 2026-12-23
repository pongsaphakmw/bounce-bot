import type { AdapterContext } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

/** Kept on the row's metadata, which the next sign-in replaces. */
const DROPPED_AT = "signInDroppedAt";

function metadataObject(metadata: unknown): Record<string, unknown> {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
}

/** Since when a connected account has needed a new sign-in, if a read or call has found that. */
export function signInDroppedAt(metadata: unknown): Date | undefined {
  const value = metadataObject(metadata)[DROPPED_AT];
  return typeof value === "string" ? new Date(value) : undefined;
}

/**
 * Remember what a provider just said about connected accounts, so it can be shown later without
 * asking again. The row's status stays as it is: runs still pick their accounts as before.
 */
export function signInRecorder(
  prisma: Pick<PrismaClient, "connection">,
): NonNullable<AdapterContext["recordSignIn"]> {
  return async ({ dropped, live }) => {
    const ids = [...dropped, ...live];
    if (ids.length === 0) return;
    const rows = await prisma.connection.findMany({
      where: { id: { in: ids }, status: "connected" },
      select: { id: true, metadata: true, updatedAt: true },
    });
    for (const row of rows) {
      const drop = dropped.includes(row.id);
      if (Boolean(signInDroppedAt(row.metadata)) === drop) continue;
      const { [DROPPED_AT]: _, ...rest } = metadataObject(row.metadata);
      // A sign-in that began since the read owns the row now.
      await prisma.connection.updateMany({
        where: { id: row.id, status: "connected", updatedAt: row.updatedAt },
        data: {
          metadata: (drop
            ? { ...rest, [DROPPED_AT]: new Date().toISOString() }
            : rest) as Prisma.InputJsonObject,
        },
      });
    }
  };
}

/** Record what a check of an organization's saved accounts found. */
export function recordCheckedSignIns<
  T extends { id: string; provider: string; providerRef: string | null },
>(prisma: Pick<PrismaClient, "connection">, rows: T[], needsReconnect: (row: T) => boolean) {
  return bestEffort(
    "record organization app sign-ins",
    signInRecorder(prisma)({
      dropped: rows.filter(needsReconnect).map((row) => row.id),
      live: rows.filter((row) => !needsReconnect(row)).map((row) => row.id),
    }),
  );
}
