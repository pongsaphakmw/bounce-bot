import type {
  AdapterContext,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { isTimeoutError, parseRetryAfter } from "@rakazo/core";
import { z } from "zod";
import { combineSignals, sanitizeConnectorError } from "../../../integrations/connector-safety.js";
import { WebProviderStatusError, webProviderBusy } from "../../../web/web-fetch-fallback.js";
import { clampMaxResults } from "../../../web/web-limits.js";
import { mapPublicSearchHits, WEB_TOOLS_USER_AGENT } from "../../../web/web-provider-utils.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";
import { decodeWebText, fetchSafeHttpRequest } from "../../../web/web-ssrf.js";

const DEFAULT_SERPAPI_ENDPOINT = "https://serpapi.com/search.json";
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;

const serpApiResponseSchema = z.object({
  error: z.string().optional(),
  organic_results: z
    .array(
      z.object({
        link: z.string().max(8_192),
        title: z.string().nullable().optional(),
        snippet: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

export type SerpApiWebOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  apiKey?: string;
  engine?: string;
  endpoint?: string;
  searchTimeoutMs?: number;
  userAgent?: string;
};

/** Web search via SerpAPI, reading pages with the reader it is given. */
export class SerpApiWebProvider implements WebProvider {
  private readonly apiKey: string | undefined;
  private readonly engine: string;
  private readonly endpoint: string;
  private readonly searchTimeoutMs: number;
  private readonly userAgent: string;

  constructor(
    private readonly reader: WebFetchProvider,
    private readonly options: SerpApiWebOptions = {},
  ) {
    this.apiKey = (options.apiKey ?? process.env.SERPAPI_API_KEY)?.trim() || undefined;
    this.engine = (options.engine ?? process.env.SERPAPI_ENGINE)?.trim() || "google";
    this.endpoint = options.endpoint?.trim() || DEFAULT_SERPAPI_ENDPOINT;
    this.searchTimeoutMs = options.searchTimeoutMs ?? 20_000;
    this.userAgent = options.userAgent ?? WEB_TOOLS_USER_AGENT;
  }

  describe() {
    return {
      id: "serpapi",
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
    if (!this.apiKey) {
      throw new Error("SERPAPI_API_KEY is required for SerpAPI web search");
    }

    const maxResults = clampMaxResults(request.maxResults);
    const searchUrl = new URL(this.endpoint);
    searchUrl.searchParams.set("engine", this.engine);
    searchUrl.searchParams.set("q", query);
    searchUrl.searchParams.set("num", String(maxResults));
    searchUrl.searchParams.set("api_key", this.apiKey);

    let response: Awaited<ReturnType<typeof fetchSafeHttpRequest>>;
    try {
      response = await fetchSafeHttpRequest(
        searchUrl.href,
        {
          method: "GET",
          headers: { Accept: "application/json" },
        },
        {
          fetch: this.options.fetch,
          resolveHostname: this.options.resolveHostname,
          timeoutMs: this.searchTimeoutMs,
          maxBytes: MAX_SEARCH_RESPONSE_BYTES,
          userAgent: this.userAgent,
          signal: combineSignals(request.signal, context.signal),
        },
      );
    } catch (error) {
      // A provider chain knows a timeout by its name; any other message may quote the keyed URL.
      if (isTimeoutError(error)) throw new DOMException("SerpAPI search timed out", "TimeoutError");
      throw new Error(
        `SerpAPI search failed: ${sanitizeConnectorError(error, [this.apiKey, encodeURIComponent(this.apiKey)])}`,
      );
    }

    if (response.status < 200 || response.status >= 300) {
      throw (
        webProviderBusy(response.status, {
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
        }) ??
        new WebProviderStatusError(
          response.status,
          `SerpAPI search failed with HTTP ${response.status}`,
        )
      );
    }

    const body = decodeWebText(response.body, response.headers.get("content-type"));
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new Error("Invalid SerpAPI search response");
    }

    const parsed = serpApiResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error("Invalid SerpAPI search response");
    }
    if (parsed.data.error) {
      throw new Error(`SerpAPI: ${parsed.data.error.slice(0, 500)}`);
    }

    const items = parsed.data.organic_results ?? [];
    return mapPublicSearchHits(items, maxResults, (item) => ({
      url: item.link,
      title: item.title,
      snippet: item.snippet,
    }));
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    return this.reader.fetch(request, context);
  }
}
