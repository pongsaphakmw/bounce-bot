import { randomBytes } from "node:crypto";
import { sliceWellFormed, textBoundary } from "@rakazo/core";
import { redactKeptToolText } from "../../integrations/connector-safety.js";
import {
  TOOL_RESULT_BAD_OFFSET,
  TOOL_RESULT_UNAVAILABLE,
  toolResultRecoveryNotice,
} from "./tool-result-recovery.prompt.js";

const RESULT_MAX_BYTES = 1_000_000;
const ATTEMPT_MAX_BYTES = 4_000_000;
const PAGE_MAX_BYTES = 4_096;

// A JSON escape is one unit of the retained text, even when a page
// only contains a fragment of the JSON. Keep escaped surrogate pairs together.
function pageBoundary(text: string, limit: number): number {
  const end = textBoundary(text, limit);
  if (end === 0 || end === text.length) return end;
  // A pair of Unicode escapes spans at most 12 code units. If the window
  // starts inside a run of backslashes, skip the one escaped from outside.
  const start = Math.max(0, end - 11);
  let run = start;
  while (run > 0 && text[run - 1] === "\\") run--;
  const from = start + ((start - run) % 2);
  const escapes =
    /\\(?:u[dD][89a-bA-B][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\s\S])/g;
  for (const match of text.slice(from, end + 11).matchAll(escapes)) {
    const index = from + match.index;
    if (index >= end) break;
    if (index + match[0].length > end) return index;
  }
  return end;
}

function pageJson(part: string, offset: number, hasMore: boolean): string {
  return JSON.stringify({
    untrusted: true,
    text: part,
    offset,
    ...(hasMore ? { nextOffset: offset + part.length } : {}),
  });
}

function encodePage(text: string, offset: number, size: number, hasMore = false): string {
  const encode = (length: number) => {
    const part = sliceWellFormed(text, length);
    return pageJson(part, offset, hasMore || part.length < text.length);
  };
  let low = 0;
  let high = Math.min(size, text.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(encode(middle), "utf8") <= size) low = middle;
    else high = middle - 1;
  }
  return encode(pageBoundary(text, low));
}

/** Keep the cursor aligned with the text the model actually receives under context pressure. */
export function shortenToolResultPage(source: string, size: number): string | undefined {
  try {
    const page = JSON.parse(source);
    if (
      page?.untrusted === true &&
      typeof page.text === "string" &&
      Number.isSafeInteger(page.offset)
    )
      return encodePage(page.text, page.offset, size, page.nextOffset !== undefined);
  } catch {
    return undefined;
  }
}

/** A shortened result's full text, redacted, as the turn checkpoint carries it. */
export interface KeptToolResult {
  callId: string;
  id: string;
  text: string;
}

/** Where a page the bot read stands in a kept result, so a checkpoint need not hold its text. */
export interface ToolResultPage {
  id: string;
  offset: number;
  length: number;
}

/** The page as `read` sends it, or nothing when its result was not kept. */
export function rebuildToolResultPage(
  { id, offset, length }: ToolResultPage,
  kept: readonly KeptToolResult[] = [],
): string | undefined {
  const text = kept.find((result) => result.id === id)?.text;
  if (text === undefined || offset + length > text.length) return;
  return pageJson(text.slice(offset, offset + length), offset, offset + length < text.length);
}

/** Locate a page the model was sent. Only a byte-for-byte match counts. */
export function findToolResultPage(
  source: string,
  kept: readonly KeptToolResult[] = [],
): ToolResultPage | undefined {
  let page: { text?: unknown; offset?: unknown };
  try {
    page = JSON.parse(source);
  } catch {
    return;
  }
  const { text, offset } = page ?? {};
  if (typeof text !== "string" || typeof offset !== "number") return;
  for (const { id } of kept) {
    const found = { id, offset, length: text.length };
    if (rebuildToolResultPage(found, kept) === source) return found;
  }
}

/**
 * One store per runtime invocation, shared with no other agent. A resumed attempt of the same
 * run starts from what its turn checkpoint kept, so the notices already sent stay readable.
 */
export class ToolResultRecovery {
  private readonly results = new Map<string, string>();
  private readonly ids = new Map<string, string>();
  private readonly candidates = new Set<string>();
  private bytes = 0;
  /** The live list a turn checkpoint holds, so results kept after a capture are saved too. */
  readonly kept: KeptToolResult[] = [];

  constructor(
    private readonly secrets: readonly string[] = [],
    restored: readonly KeptToolResult[] = [],
  ) {
    for (const result of restored) {
      this.add(result);
      this.bytes += Buffer.byteLength(result.text, "utf8");
    }
  }

  private add(result: KeptToolResult): void {
    this.results.set(result.id, result.text);
    this.ids.set(result.callId, result.id);
    this.kept.push(result);
  }

  offer(callId: string, text: string): void {
    if (callId && text.length > 128 && text.length <= RESULT_MAX_BYTES) this.candidates.add(callId);
  }

  private retain(callId: string, text: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > RESULT_MAX_BYTES || this.bytes + bytes > ATTEMPT_MAX_BYTES) return;
    const safe = redactKeptToolText(
      text,
      this.secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]),
    );
    const safeBytes = Buffer.byteLength(safe, "utf8");
    if (safeBytes > RESULT_MAX_BYTES || this.bytes + safeBytes > ATTEMPT_MAX_BYTES) return;
    const id = randomBytes(9).toString("base64url");
    this.add({ callId, id, text: safe });
    this.bytes += Math.max(bytes, safeBytes);
  }

  notice = (callId: string, shortenedFrom?: string): string | undefined => {
    if (shortenedFrom !== undefined && this.candidates.delete(callId))
      this.retain(callId, shortenedFrom);
    const id = this.ids.get(callId);
    return id === undefined ? undefined : toolResultRecoveryNotice(id);
  };

  read({ id, offset = 0 }: Record<string, unknown>): string {
    const text = typeof id === "string" ? this.results.get(id) : undefined;
    if (text === undefined) return JSON.stringify({ error: TOOL_RESULT_UNAVAILABLE });
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= text.length ||
      pageBoundary(text, offset) !== offset
    )
      return JSON.stringify({ error: TOOL_RESULT_BAD_OFFSET });
    return encodePage(text.slice(offset), offset, PAGE_MAX_BYTES);
  }
}
