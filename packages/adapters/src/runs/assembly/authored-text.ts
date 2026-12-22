import { containsMeetingTranscript, isLiveCallClientNonce } from "@rakazo/core";
import { readMessageBlocks } from "@rakazo/db";

/** Words of these are another sender's, or carry text from outside the chat. */
const OUTSIDE_BLOCKS = new Set(["channel_message", "bot_message_received", "delivery"]);

/** The texts a person typed in their message; none when any of it may be someone else's words. */
export function typedTexts(
  message: Parameters<typeof readMessageBlocks>[0] & { clientNonce?: string | null },
): string[] {
  // A live call's text is the voice model's wording.
  if (isLiveCallClientNonce(message.clientNonce)) return [];
  const { blocks, intact } = readMessageBlocks(message);
  if (!intact || blocks.some((block) => OUTSIDE_BLOCKS.has(block.kind))) return [];
  return blocks.flatMap((block) =>
    block.kind === "text" && !containsMeetingTranscript(block.text) ? [block.text] : [],
  );
}

/**
 * The lines of a text that its author wrote. Markdown quotes and code blocks are someone else's:
 * one undefined stands where they were.
 */
export function authoredLines(text: string): (string | undefined)[] {
  const lines: (string | undefined)[] = [];
  let fence: string | undefined;
  // A quote runs on to the next blank line, as Markdown reads it.
  let quoting = false;
  const leaveOut = () => {
    if (!lines.length || lines.at(-1) !== undefined) lines.push(undefined);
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
  return lines;
}
