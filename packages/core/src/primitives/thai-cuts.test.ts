import { REPLY_QUOTE_MAX_LENGTH, truncateReplyQuote } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { truncatedPlainText } from "../messages/markdown-plain.js";
import { compactReplyExcerpt } from "../messages/message-replies.js";
import { snippetAroundMatch } from "./search.js";

// Each limit falls between ท and the vowel above it.
const filler = (limit: number) => "ก".repeat(limit - 1);

describe("Thai text cut for a person to read", () => {
  it("keeps a reply quote, reply excerpt and notification text whole", () => {
    const quote = filler(REPLY_QUOTE_MAX_LENGTH);
    expect(truncateReplyQuote(`${quote}ที่`)).toBe(quote);
    expect(compactReplyExcerpt(`${filler(280)}ที่`)).toBe(filler(280));
    expect(truncatedPlainText(`**${filler(20)}ที่**`, 20)).toBe(filler(20));
  });

  it("starts and ends a search snippet between characters", () => {
    expect(snippetAroundMatch(`${filler(120)}ที่`, "")).toBe(filler(120));
    const tail = "ก".repeat(38);
    expect(snippetAroundMatch(`ขอที่${tail}needle`, "needle")).toBe(`…ที่${tail}needle`);
    expect(snippetAroundMatch(`needle${"ก".repeat(113)}ที่`, "needle")).toBe(
      `needle${"ก".repeat(113)}…`,
    );
  });
});
