import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { parseRetryAfter } from "@rakazo/core";
import { z } from "zod";
import { combineSignals } from "../../../integrations/connector-safety.js";
import { WebProviderStatusError, webProviderBusy } from "../../../web/web-fetch-fallback.js";
import {
  clampMaxChars,
  clampMaxResults,
  clampOffset,
  pageWindow,
} from "../../../web/web-limits.js";
import {
  MAX_WEB_TITLE_CHARS,
  mapPublicSearchHits,
  publicPageUrl,
  WEB_TOOLS_USER_AGENT,
} from "../../../web/web-provider-utils.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";
import { assertSafeWebUrl, decodeWebText, fetchSafeHttpRequest } from "../../../web/web-ssrf.js";

const DEFAULT_BASE_URL = "https://api.firecrawl.dev";
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SCRAPE_RESPONSE_BYTES = 5 * 1024 * 1024;

const firecrawlHitSchema = z.object({
  url: z.string().max(8_192),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  markdown: z.string().nullable().optional(),
});

const firecrawlSearchSchema = z.object({
  success: z.boolean().optional(),
  error: z.string().optional(),
  data: z
    .union([z.array(firecrawlHitSchema), z.object({ web: z.array(firecrawlHitSchema).optional() })])
    .optional(),
});

const firecrawlScrapeSchema = z.object({
  success: z.boolean().optional(),
  error: z.string().optional(),
  data: z
    .object({
      markdown: z.string().nullable().optional(),
      metadata: z
        .object({
          title: z.string().nullable().optional(),
          sourceURL: z.string().max(8_192).nullable().optional(),
        })
        .optional(),
    })
    .optional(),
});

type FirecrawlWebOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  apiKey?: string;
  baseUrl?: string;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  userAgent?: string;
};

/** Web search and markdown page scraping via Firecrawl (hosted or self-hosted). */
export class FirecrawlWebProvider implements WebProvider {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly searchTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly userAgent: string;

  constructor(private readonly options: FirecrawlWebOptions = {}) {
    this.apiKey = (options.apiKey ?? process.env.FIRECRAWL_API_KEY)?.trim() || undefined;
    this.baseUrl = (
      (options.baseUrl ?? process.env.FIRECRAWL_BASE_URL)?.trim() || DEFAULT_BASE_URL
    ).replace(/\/+$/, "");
    this.searchTimeoutMs = options.searchTimeoutMs ?? 30_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 30_000;
    this.userAgent = options.userAgent ?? WEB_TOOLS_USER_AGENT;
  }

  describe() {
    return {
      id: "firecrawl",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: false,
        native: false,
        readability: true,
      },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    const query = request.query.trim();
    if (!query) throw new Error("query is required");
    const maxResults = clampMaxResults(request.maxResults);

    const parsed = await this.postJson(
      `${this.baseUrl}/v1/search`,
      { query, limit: maxResults },
      combineSignals(request.signal, context.signal),
      this.searchTimeoutMs,
      MAX_SEARCH_RESPONSE_BYTES,
      firecrawlSearchSchema,
      "search",
    );

    if (parsed.success === false) {
      throw new Error(
        `Firecrawl search failed: ${(parsed.error ?? "request failed").slice(0, 500)}`,
      );
    }

    const items = Array.isArray(parsed.data) ? parsed.data : (parsed.data?.web ?? []);
    return mapPublicSearchHits(items, maxResults, (hit) => ({
      url: hit.url,
      title: hit.title,
      snippet: hit.description?.trim() || hit.markdown?.trim() || "",
    }));
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const maxChars = clampMaxChars(request.maxChars);
    const offset = clampOffset(request.offset);
    const signal = combineSignals(request.signal, context.signal);
    // Validate before disclosing the requested URL to the remote extraction service.
    const url = await assertSafeWebUrl(request.url, this.options.resolveHostname, signal);

    const parsed = await this.postJson(
      `${this.baseUrl}/v1/scrape`,
      { url: url.href, formats: ["markdown"], onlyMainContent: true },
      signal,
      this.fetchTimeoutMs,
      MAX_SCRAPE_RESPONSE_BYTES,
      firecrawlScrapeSchema,
      "scrape",
    );

    if (parsed.success === false) {
      throw new Error(
        `Firecrawl scrape failed: ${(parsed.error ?? "request failed").slice(0, 500)}`,
      );
    }

    const markdown = parsed.data?.markdown ?? "";
    if (!/\S/.test(markdown)) {
      throw new Error("Firecrawl returned empty page content");
    }

    const pageUrl =
      (parsed.data?.metadata?.sourceURL
        ? publicPageUrl(parsed.data.metadata.sourceURL)
        : undefined) ?? url.href;
    return {
      url: pageUrl,
      title: parsed.data?.metadata?.title?.trim().slice(0, MAX_WEB_TITLE_CHARS) || pageUrl,
      ...pageWindow(markdown.slice(offset), maxChars, offset),
    };
  }

  private authHeaders(): Record<string, string> {
    if (this.baseUrl === DEFAULT_BASE_URL && !this.apiKey) {
      throw new Error("FIRECRAWL_API_KEY is required for Firecrawl web tools");
    }
    return {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }

  private async postJson<T>(
    endpoint: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number,
    maxBytes: number,
    schema: z.ZodType<T>,
    operation: "search" | "scrape",
  ): Promise<T> {
    const response = await fetchSafeHttpRequest(
      endpoint,
      {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(payload),
      },
      {
        fetch: this.options.fetch,
        resolveHostname: this.options.resolveHostname,
        timeoutMs,
        maxBytes,
        userAgent: this.userAgent,
        signal,
      },
    );

    if (response.status < 200 || response.status >= 300) {
      throw (
        webProviderBusy(response.status, {
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
        }) ??
        new WebProviderStatusError(
          response.status,
          `Firecrawl ${operation} failed with HTTP ${response.status}`,
        )
      );
    }

    const body = decodeWebText(response.body, response.headers.get("content-type"));
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new Error(`Invalid Firecrawl ${operation} response`);
    }

    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`Invalid Firecrawl ${operation} response`);
    }
    return parsed.data;
  }
}
