import { decodeHtmlEntities } from "@rakazo/contracts";

const BLOCK_TAGS = new Set([
  "article",
  "blockquote",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tr",
  "ul",
]);

// A tag opens with a name followed by a space, `/` or `>`, so prose such as `a < b` stays text.
const TAG_START = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)(?=[\s/>])|<[!?]/y;
const SKIPPED_END = {
  script: /<\/script\b[^>]*>/gi,
  style: /<\/style\b[^>]*>/gi,
};

/**
 * A description as plain text. Tags are dropped, `<br>` and the end of a block become line
 * breaks, script and style content is removed, and entities are decoded last, so text that
 * spells out a tag (`&lt;b&gt;`) stays text. The output is never parsed as markup again.
 */
export function plainTextFromHtml(source: string): string {
  let text = "";
  let at = 0;
  let unclosed = false;
  while (at < source.length) {
    const open = source.indexOf("<", at);
    if (open === -1) break;
    text += source.slice(at, open);
    TAG_START.lastIndex = open;
    const start = unclosed ? null : TAG_START.exec(source);
    const close = start ? source.indexOf(">", open) : -1;
    if (!start || close === -1) {
      // Once no `>` is left, no later `<` can open a tag, which keeps this one pass.
      if (start) unclosed = true;
      text += "<";
      at = open + 1;
      continue;
    }
    const name = start[2]?.toLowerCase() ?? "";
    at = close + 1;
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open + 4);
      at = end === -1 ? source.length : end + 3;
    } else if (start[1] !== "/" && (name === "script" || name === "style")) {
      const skipped = SKIPPED_END[name];
      skipped.lastIndex = at;
      const end = skipped.exec(source);
      at = end ? end.index + end[0].length : source.length;
    } else if (name === "br") {
      text += "\n";
    } else if (BLOCK_TAGS.has(name)) {
      if (text !== "" && !text.endsWith("\n")) text += "\n";
      if (name === "li" && start[1] !== "/") text += "- ";
    }
  }
  text += source.slice(at);
  return decodeHtmlEntities(text)
    .replaceAll("\u00a0", " ")
    .replaceAll(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replaceAll(/[ \t]+/g, " ").trim())
    .join("\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}
