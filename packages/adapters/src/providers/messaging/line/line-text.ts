import type { MessagingOutbound } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { convertEmojiPlaceholders, parseMarkdown } from "chat";
import { splitMarkdown } from "../../../messaging/markdown-split.js";

/** A text message holds 5,000 UTF-16 code units. */
export const LINE_TEXT_LIMIT = 5_000;

interface Node {
  type: string;
  children?: Node[];
  value?: string;
  url?: string;
  alt?: string | null;
  identifier?: string;
  label?: string | null;
  ordered?: boolean | null;
  start?: number | null;
}

/** LINE shows no Markdown, so a reply is written out as plain text that still reads in order. */
export function linePlainText(markdown: string): string {
  let text: string;
  try {
    const root = parseMarkdown(markdown) as Node;
    text = render(root, definitions(root)).trim();
  } catch (error) {
    // Markers nested too deep to parse go out as written.
    getLogger().warn("sending a reply as literal text: reading its Markdown failed", { error });
    text = markdown;
  }
  return convertEmojiPlaceholders(text || markdown, "gchat");
}

function definitions(node: Node, found = new Map<string, string>()): Map<string, string> {
  if (node.type === "definition" && node.identifier && node.url) {
    found.set(node.identifier, node.url);
  }
  for (const child of node.children ?? []) definitions(child, found);
  return found;
}

function render(node: Node, links: Map<string, string>): string {
  const inner = (separator = "") =>
    (node.children ?? [])
      .map((child) => render(child, links))
      .filter((part) => part !== "")
      .join(separator);
  switch (node.type) {
    case "root":
    case "blockquote": {
      const body = inner("\n\n");
      return node.type === "root" ? body : body.replace(/^/gm, "> ");
    }
    case "list":
      return (node.children ?? [])
        .map((item, index) => {
          const marker = node.ordered ? `${(node.start ?? 1) + index}. ` : "- ";
          return marker + render(item, links).replace(/\n/g, `\n${" ".repeat(marker.length)}`);
        })
        .join("\n");
    case "listItem":
      return inner("\n");
    case "table":
      return inner("\n");
    case "tableRow":
      return (node.children ?? []).map((cell) => render(cell, links)).join(" | ");
    case "thematicBreak":
      return "---";
    case "break":
      return "\n";
    case "definition":
      return "";
    case "link":
    case "linkReference":
      return linked(inner(), node.url ?? links.get(node.identifier ?? ""));
    case "image":
    case "imageReference":
      return linked(node.alt ?? "", node.url ?? links.get(node.identifier ?? ""));
    case "footnoteReference":
      return `[^${node.label ?? node.identifier}]`;
    case "footnoteDefinition":
      return `[^${node.label ?? node.identifier}]: ${inner("\n")}`;
    default:
      return node.value ?? inner();
  }
}

/** A link's address follows its label unless the label already is the address. */
function linked(label: string, url: string | undefined): string {
  if (!url) return label;
  const bare = url.replace(/^(?:https?:\/\/|mailto:)/, "");
  if (!label) return url;
  if (label === url || label === bare || label === bare.replace(/\/$/, "")) return url;
  return `${label} (${url})`;
}

export const lineOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) =>
    splitMarkdown(body, { limit: LINE_TEXT_LIMIT, sent: (part) => [linePlainText(part)] }),
};
