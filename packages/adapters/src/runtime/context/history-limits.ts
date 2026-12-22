import type { HistoryLimit } from "@rakazo/contracts";
import { containsMeetingTranscript, isLiveCallClientNonce } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { canViewBot, readMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import * as z from "zod";
import {
  limitWords,
  MAX_HISTORY_LIMIT_CHARS,
  MAX_HISTORY_LIMITS,
  MAX_HISTORY_LIMITS_CHARS,
} from "./history-limits.prompt.js";

type LimitSourceMessage = {
  id: string;
  seq: number;
  role: string;
  authorUserId?: string | null;
  clientNonce?: string | null;
  blocks: unknown;
};

/** Words of these are another sender's, or carry text from outside the chat. */
const OUTSIDE_BLOCKS = new Set(["channel_message", "bot_message_received", "delivery"]);

/**
 * The passages of a message that its author wrote: none for anything a person did not send
 * themselves. Markdown quotes and code blocks are someone else's text, and cut the passages.
 */
export function ownPassages(message: LimitSourceMessage): string[] {
  if (message.role !== "user" || !message.authorUserId) return [];
  // A live call's delegated text is the voice model's wording.
  if (isLiveCallClientNonce(message.clientNonce)) return [];
  const read = readMessageBlocks(message);
  if (!read.intact || read.blocks.some((block) => OUTSIDE_BLOCKS.has(block.kind))) return [];
  return read.blocks.flatMap((block) =>
    block.kind === "text" && !containsMeetingTranscript(block.text)
      ? unquotedPassages(block.text)
      : [],
  );
}

function unquotedPassages(text: string): string[] {
  const passages: string[] = [];
  let lines: string[] = [];
  let fence: string | undefined;
  // A quote runs on to the next blank line, as Markdown reads it.
  let quoting = false;
  const cut = () => {
    if (lines.length) passages.push(lines.join("\n"));
    lines = [];
  };
  for (const line of text.split("\n")) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) {
      if (marker === fence) fence = undefined;
    } else if (marker) {
      fence = marker;
      cut();
    } else if (/^\s*>/.test(line)) {
      quoting = true;
      cut();
    } else if (quoting) {
      quoting = line.trim() !== "";
    } else {
      lines.push(line);
    }
  }
  cut();
  return passages;
}

/**
 * The authors who may instruct this chat's bot now, by the rule a send is held to: in a member's
 * own chat that member, otherwise a member of the Space who can see the bot.
 */
export async function limitAuthors(
  prisma: PrismaClient,
  thread: { spaceId: string; memberUserId?: string | null },
  botId: string,
  messages: LimitSourceMessage[],
): Promise<Set<string>> {
  const written = new Set(
    messages.flatMap((message) =>
      ownPassages(message).length ? [message.authorUserId as string] : [],
    ),
  );
  const allowed = new Set<string>();
  for (const userId of written) {
    if (thread.memberUserId && userId !== thread.memberUserId) continue;
    const actor = { spaceId: thread.spaceId, userId };
    const member = await prisma.spaceMember.findUnique({
      where: { spaceId_userId: actor },
      select: { id: true },
    });
    if (member && (await canViewBot(prisma, actor, botId))) allowed.add(userId);
  }
  return allowed;
}

const Addition = z.object({ seq: z.number().int(), words: z.string() });
const Lift = Addition.extend({ id: z.number().int() });
const Answer = z.object({ add: z.array(z.unknown()), lift: z.array(z.unknown()) });

/** The proposals in an answer, or null when it cannot be read. */
export function parseLimitsAnswer(answer: string): z.infer<typeof Answer> | null {
  const open = answer.indexOf("{");
  if (open < 0) return null;
  try {
    return Answer.parse(JSON.parse(answer.slice(open, answer.lastIndexOf("}") + 1)));
  } catch {
    return null;
  }
}

/**
 * The limits to store after a batch, or null when nothing changed. Kept limits are carried as
 * they are; the model can only propose new ones and lifts, and each must quote words that a
 * permitted author wrote themselves in this batch. Its words only find the place: what is kept is
 * the author's whole paragraph, so a passage cut short cannot turn their meaning round.
 */
export function nextHistoryLimits(options: {
  threadId: string;
  previous: HistoryLimit[];
  proposed: { add: unknown[]; lift: unknown[] };
  messages: LimitSourceMessage[];
  authors: ReadonlySet<string>;
  /** Names to keep with each quote, in a space several people share. */
  people: ReadonlyMap<string, string> | null;
}): HistoryLimit[] | null {
  const bySeq = new Map(options.messages.map((message) => [message.seq, message]));
  const reject = (reason: string, seq?: number) =>
    getLogger().warn("history.limits chat limit rejected", {
      "thread.id": options.threadId,
      "history.limits.limit_reason": reason,
      ...(seq === undefined ? {} : { "history.limits.message_seq": seq }),
    });
  const quoted = (seq: number, raw: string) => {
    const words = raw.trim();
    const message = bySeq.get(seq);
    if (!message || !words || !options.authors.has(message.authorUserId ?? ""))
      return reject("not_a_permitted_message", seq);
    const paragraph = ownPassages(message)
      .flatMap((passage) => passage.split(/\n\s*\n/))
      .find((candidate) => candidate.includes(words))
      ?.trim();
    if (!paragraph) return reject("words_not_in_message", seq);
    // Never clipped: what stands above a line can turn its meaning.
    if (limitWords(paragraph).length > MAX_HISTORY_LIMIT_CHARS) return reject("too_long", seq);
    const by = options.people?.get(message.authorUserId as string);
    return { seq, words: paragraph, ...(by ? { by } : {}) };
  };

  const limits = [...options.previous];
  const listed = options.previous.filter((limit) => !limit.lifted);
  let changed = false;
  for (const item of options.proposed.lift) {
    const lift = Lift.safeParse(item);
    const limit = lift.success ? listed[lift.data.id - 1] : undefined;
    if (!lift.success || !limit) {
      reject("unreadable_lift");
      continue;
    }
    const lifted = quoted(lift.data.seq, lift.data.words);
    if (!lifted || lifted.seq <= limit.seq) continue;
    limits[limits.indexOf(limit)] = { ...limit, lifted };
    changed = true;
  }
  for (const item of options.proposed.add) {
    const addition = Addition.safeParse(item);
    if (!addition.success) {
      reject("unreadable_limit");
      continue;
    }
    const added = quoted(addition.data.seq, addition.data.words);
    if (!added) continue;
    if (limits.some((limit) => limit.seq === added.seq && limit.words === added.words)) continue;
    limits.push(added);
    changed = true;
  }
  return changed ? capped(options.threadId, limits) : null;
}

/** Past the count or the total size, lifted limits go first and then the oldest. */
function capped(threadId: string, limits: HistoryLimit[]): HistoryLimit[] {
  const ranked = [...limits].sort(
    (left, right) => Number(!right.lifted) - Number(!left.lifted) || right.seq - left.seq,
  );
  let kept = 0;
  let size = 0;
  for (const limit of ranked.slice(0, MAX_HISTORY_LIMITS)) {
    size += limitWords(limit.words).length;
    if (limit.lifted) size += limitWords(limit.lifted.words).length;
    if (size > MAX_HISTORY_LIMITS_CHARS) break;
    kept += 1;
  }
  for (const dropped of ranked.slice(kept)) {
    getLogger().warn("history.limits chat limit dropped: list full", {
      "thread.id": threadId,
      "history.limits.message_seq": dropped.seq,
      "history.limits.limit_lifted": Boolean(dropped.lifted),
    });
  }
  return ranked.slice(0, kept).sort((left, right) => left.seq - right.seq);
}
