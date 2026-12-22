import * as z from "zod";

const Quote = {
  /** The message the words stand in. */
  seq: z.number().int(),
  /** Copied exactly from that message. */
  words: z.string(),
  /** Who wrote it, in a space several people share. */
  by: z.string().optional(),
};

/** Something a person told a bot not to do, or to ask about first, kept after it leaves the recent history. */
export const HistoryLimitSchema = z.object({
  ...Quote,
  /** A later message of a person's that withdrew or changed it. */
  lifted: z.object(Quote).optional(),
});
export type HistoryLimit = z.infer<typeof HistoryLimitSchema>;
