import type { HistoryLimit } from "@rakazo/contracts";
import { HistoryLimitSchema } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import * as z from "zod";

const StoredLimits = z.object({
  generation: z.number().int(),
  /** Messages up to here were read for limits. */
  readThroughSeq: z.number().int(),
  /** Messages up to here were sent in a read that failed, which waits for newer ones. */
  failedThroughSeq: z.number().int().optional(),
  limits: z.array(HistoryLimitSchema),
});

type HistoryLimitState = Omit<z.infer<typeof StoredLimits>, "generation">;

/** The value of `threads.historyLimits`; the column is encrypted like the summary. */
export function storedHistoryLimits(generation: number, state: HistoryLimitState): string {
  return JSON.stringify({ generation, ...state });
}

/**
 * The limits a thread holds now, and how far it was read. A release without them clears a chat
 * by moving its generation on and leaves the column behind, so another generation's are gone.
 */
export function readHistoryLimitState(
  value: string | null | undefined,
  generation: number,
): HistoryLimitState {
  const empty = { limits: [], readThroughSeq: -1 };
  if (!value) return empty;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    json = undefined;
  }
  const stored = StoredLimits.safeParse(json);
  if (!stored.success) {
    getLogger().error("Stored chat limits are unreadable");
    return empty;
  }
  const { generation: storedGeneration, ...state } = stored.data;
  return storedGeneration === generation ? state : empty;
}

export function readHistoryLimits(
  value: string | null | undefined,
  generation: number,
): HistoryLimit[] {
  return readHistoryLimitState(value, generation).limits;
}

/** The export field of a thread's limits, left out when it has none. */
export function exportedHistoryLimits(
  value: string | null | undefined,
  generation: number,
): { historyLimits?: HistoryLimit[] } {
  const limits = readHistoryLimits(value, generation);
  return limits.length ? { historyLimits: limits } : {};
}

/** A chat's summary and the limits kept beside it are forgotten together. */
export const FORGOTTEN_SUMMARY = {
  historyCompactionSummary: null,
  historyLimits: null,
} as const;

/** An imported chat starts its own generations, and its limits belong to the first. */
export function importedSummary(record: {
  historyCompactionSummary: string | null;
  historyLimits?: HistoryLimit[];
}) {
  const { historyCompactionSummary, historyLimits } = record;
  return {
    historyCompactionSummary,
    ...(historyLimits?.length
      ? {
          // Read again from the start of what is kept: repeats are not added twice.
          historyLimits: storedHistoryLimits(0, { limits: historyLimits, readThroughSeq: -1 }),
          historyCompactionGeneration: 0,
        }
      : {}),
  };
}
