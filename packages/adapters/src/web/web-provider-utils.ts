import type { WebSearchHit } from "@rakazo/adapter-kit";

export const WEB_TOOLS_USER_AGENT = "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)";
const MAX_WEB_SNIPPET_CHARS = 8_000;
export const MAX_WEB_TITLE_CHARS = 1_000;

/** Keep citations public HTTP(S) URLs without embedded credentials. */
export function publicPageUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    /* Malformed provider URLs are not usable citations. */
  }
  return undefined;
}

/** Map candidate search hits to validated, length-bounded WebSearchHit entries. */
export function mapPublicSearchHits<T>(
  items: readonly T[],
  maxResults: number,
  extract: (item: T) => { url: string; title?: string | null; snippet?: string | null },
): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  for (const item of items) {
    const candidate = extract(item);
    const url = publicPageUrl(candidate.url);
    if (!url) continue;
    hits.push({
      url,
      title: candidate.title?.trim().slice(0, MAX_WEB_TITLE_CHARS) || url,
      snippet: (candidate.snippet ?? "").trim().slice(0, MAX_WEB_SNIPPET_CHARS),
    });
    if (hits.length >= maxResults) break;
  }
  return hits;
}
