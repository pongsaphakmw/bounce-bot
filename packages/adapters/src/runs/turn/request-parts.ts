import { unescapePromptData } from "@rakazo/core";
import * as z from "zod";
import {
  lineQuestion,
  listInstructions,
  listPrompt,
  withdrawalQuestion,
} from "./request-list.prompt.js";
import type { CheckModel } from "./run-check.js";

/** One line of this many characters may ask for several things; two lines always may. */
export const LONG_REQUEST_CHARS = 160;
/** What of a message is read for requests. A longer one is mostly pasted material. */
export const MAX_REQUEST_CHARS = 16_000;
/** Parts kept of one message, and its lines put to a model that can only pick. */
const MAX_PARTS = 50;

/** Stands where a quote or code was left out. It holds no letter, so it is never a line to list. */
const LEFT_OUT = "[…]";
const LIST_MARKER = /^\s*(?:[-*+•]|\d+[.)])\s+/;
const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

/**
 * The paragraphs of a text that its author wrote: Markdown quotes and code blocks are left out. A
 * list stays with the line that introduces it, which can turn what its items say ("Do not:").
 */
export function ownParagraphs(text: string): string[] {
  const own = withoutQuotes(text);
  const spans: { start: number; end: number }[] = [];
  let offset = 0;
  let afterBlank = true;
  for (const line of own.split("\n")) {
    const start = offset;
    const end = start + line.length;
    offset = end + 1;
    if (line.trim()) {
      const previous = spans.at(-1);
      const goesOn = !afterBlank || line === LEFT_OUT || LIST_MARKER.test(line) || /^\s/.test(line);
      if (previous && goesOn) previous.end = end;
      else spans.push({ start, end });
    }
    afterBlank = !line.trim();
  }
  return spans.map(({ start, end }) => own.slice(start, end).trim()).filter(hasWords);
}

function withoutQuotes(text: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  // A quote runs on to the next blank line, as Markdown reads it.
  let quoting = false;
  const leaveOut = () => {
    if (lines.at(-1) !== LEFT_OUT) lines.push(LEFT_OUT);
  };
  for (const line of text.split("\n")) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) {
      if (marker === fence) fence = undefined;
    } else if (marker) {
      fence = marker;
      leaveOut();
    } else if (/^\s*>/.test(line)) {
      quoting = true;
      leaveOut();
    } else if (!quoting || !line.trim()) {
      quoting = false;
      lines.push(line);
    }
  }
  return lines.join("\n");
}

type Part = { words: string; paragraph: number };

/** The list items and lines of the paragraphs; a long line gives its sentences. */
function ownLines(paragraphs: readonly string[]): Part[] {
  const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
  return paragraphs.flatMap((text, paragraph) =>
    text
      .split("\n")
      .map((line) => line.replace(LIST_MARKER, ""))
      .flatMap((line) =>
        line.length < LONG_REQUEST_CHARS
          ? [line]
          : Array.from(sentences.segment(line), ({ segment }) => segment),
      )
      .filter(hasWords)
      .map((words) => ({ words: words.trim(), paragraph })),
  );
}

/** Whether a message may ask for several things, by its shape alone. */
export function mayAskSeveral(paragraphs: readonly string[]): boolean {
  const lines = paragraphs.join("\n").split("\n").filter(hasWords);
  return lines.length > 1 || lines.some((line) => line.length >= LONG_REQUEST_CHARS);
}

/** Whole paragraphs from both ends while they fit, where a person says what they want. */
function fitting(paragraphs: readonly string[]): string[] {
  let room = MAX_REQUEST_CHARS;
  const fromEnds = paragraphs
    .map((_, index) => ({ index, depth: Math.min(index, paragraphs.length - 1 - index) }))
    .sort((left, right) => left.depth - right.depth || left.index - right.index);
  const kept = new Set<number>();
  for (const { index } of fromEnds) {
    const { length } = paragraphs[index]!;
    if (length > room) continue;
    room -= length;
    kept.add(index);
  }
  return paragraphs.filter((_, index) => kept.has(index));
}

const ChatReply = z.object({
  requests: z.array(z.string()),
  withdrawn: z.array(z.object({ id: z.number().int(), words: z.string() })).default([]),
});

type RequestSplit = {
  paragraphs: string[];
  parts: Part[];
  /** Which of the open parts the message takes back or replaces, by their place in the list. */
  withdrawn: number[];
};

/**
 * Splits a message into the things it asks for, or undefined when the model's answer is unusable.
 * A chat model copies passages out of it; a model that can only pick says which of its own lines
 * are requests. Both only propose words: what counts is found here in the message.
 */
export async function splitRequest(
  model: CheckModel,
  message: readonly string[],
  open: readonly string[],
): Promise<RequestSplit | undefined> {
  const paragraphs = fitting(message);
  if (!paragraphs.length) return undefined;
  const text = paragraphs.join("\n\n");
  let proposed: string[];
  let withdrawn: number[];
  if (model.kind === "chat") {
    const reply = ChatReply.safeParse(
      await model.json({
        instructions: listInstructions(open.length > 0),
        prompt: listPrompt(text, open),
      }),
    );
    if (!reply.success) return undefined;
    proposed = reply.data.requests;
    withdrawn = reply.data.withdrawn.flatMap(({ id, words }) =>
      open[id - 1] !== undefined && standing(paragraphs, [words]).length ? [id - 1] : [],
    );
  } else {
    const lines = ownLines(paragraphs).slice(0, MAX_PARTS);
    const numbered = (words: readonly string[]) =>
      Object.fromEntries(words.map((value, index) => [index + 1, value]));
    const { picks } = await model.pick(
      {
        message: text,
        lines: numbered(lines.map(({ words }) => words)),
        ...(open.length ? { open: numbered(open) } : {}),
      },
      Object.fromEntries([
        ...lines.map((_, index) => [`line${index + 1}`, lineQuestion(`${index + 1}`)]),
        ...open.map((_, index) => [`open${index + 1}`, withdrawalQuestion(`${index + 1}`)]),
      ]),
    );
    const picked = (id: string, choice: string) => {
      const pick = picks[id];
      return pick !== undefined && pick !== "unsure" && pick.choice === choice;
    };
    proposed = lines.flatMap(({ words }, index) =>
      picked(`line${index + 1}`, "request") ? [words] : [],
    );
    withdrawn = open.flatMap((_, index) =>
      picked(`open${index + 1}`, "withdrawn") ? [index] : [],
    );
  }
  const parts = standing(paragraphs, proposed).slice(0, MAX_PARTS);
  // Nothing it named is in the message: that is no answer, not a message that asks for nothing.
  if (proposed.length && !parts.length && !withdrawn.length) return undefined;
  const used = [...new Set(parts.map(({ paragraph }) => paragraph))];
  return {
    paragraphs: used.map((index) => paragraphs[index]!),
    parts: parts.map(({ words, paragraph }) => ({ words, paragraph: used.indexOf(paragraph) })),
    withdrawn,
  };
}

/**
 * The proposed words that stand in a paragraph, in the order they stand there. Words asked for
 * twice need two places, and a passage inside one already taken is no part of its own.
 */
function standing(paragraphs: readonly string[], proposed: readonly string[]): Part[] {
  const taken: (Part & { start: number; end: number })[] = [];
  const place = (words: string) => {
    if (!hasWords(words) || words.includes(LEFT_OUT)) return false;
    for (const [paragraph, text] of paragraphs.entries()) {
      for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) {
        const start = at;
        const end = start + words.length;
        if (taken.some((t) => t.paragraph === paragraph && start < t.end && t.start < end))
          continue;
        taken.push({ words, paragraph, start, end });
        return true;
      }
    }
    return false;
  };
  // Longest first, so a fragment never takes the place of the passage around it.
  for (const words of [...proposed].sort((left, right) => right.length - left.length)) {
    // The model read the message escaped and may copy it that way.
    if (!place(words.trim())) place(unescapePromptData(words).trim());
  }
  return taken
    .sort((left, right) => left.paragraph - right.paragraph || left.start - right.start)
    .map(({ words, paragraph }) => ({ words, paragraph }));
}
