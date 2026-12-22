import type {
  AdapterContext,
  WebFetchProvider,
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
import { clampMaxResults } from "../../../web/web-limits.js";
import { mapPublicSearchHits, WEB_TOOLS_USER_AGENT } from "../../../web/web-provider-utils.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";
import { decodeWebText, fetchSafeHttpRequest } from "../../../web/web-ssrf.js";
import { braveRefusesKey } from "./brave-error.js";

const DEFAULT_BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;

const braveResponseSchema = z.object({
  web: z
    .object({
      results: z.array(
        z.object({
          url: z.string().max(8_192),
          title: z.string().nullable().optional(),
          description: z.string().nullable().optional(),
          extra_snippets: z.array(z.string()).optional(),
        }),
      ),
    })
    .optional(),
});

export type BraveSearchApiOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  apiKey?: string;
  endpoint?: string;
  searchTimeoutMs?: number;
  userAgent?: string;
};

/** Web search via Brave's Web Search API: a member's own key, or the operator's BRAVE_API_KEY. */
export class BraveSearchApiProvider implements WebProvider {
  private readonly apiKey: string | undefined;
  private readonly endpoint: string;
  private readonly searchTimeoutMs: number;
  private readonly userAgent: string;

  constructor(
    private readonly reader: WebFetchProvider,
    private readonly options: BraveSearchApiOptions = {},
  ) {
    this.apiKey = (options.apiKey ?? process.env.BRAVE_API_KEY)?.trim() || undefined;
    this.endpoint =
      (options.endpoint ?? process.env.BRAVE_SEARCH_BASE_URL)?.trim() || DEFAULT_BRAVE_ENDPOINT;
    this.searchTimeoutMs = options.searchTimeoutMs ?? 15_000;
    this.userAgent = options.userAgent ?? WEB_TOOLS_USER_AGENT;
  }

  describe() {
    return {
      id: "brave",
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
      throw new Error("BRAVE_API_KEY is required for Brave web search");
    }

    const maxResults = clampMaxResults(request.maxResults);
    const searchUrl = new URL(this.endpoint);
    searchUrl.searchParams.set("q", query);
    searchUrl.searchParams.set("count", String(maxResults));

    const response = await fetchSafeHttpRequest(
      searchUrl.href,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": this.apiKey,
        },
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

    if (response.status < 200 || response.status >= 300) {
      throw (
        webProviderBusy(response.status, {
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
        }) ??
        new WebProviderStatusError(
          response.status,
          `Brave search failed with HTTP ${response.status}`,
          braveRefusesKey(
            response.status,
            decodeWebText(response.body, response.headers.get("content-type")),
          ),
        )
      );
    }

    const body = decodeWebText(response.body, response.headers.get("content-type"));
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new Error("Invalid Brave search response");
    }

    const parsed = braveResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error("Invalid Brave search response");
    }

    const items = parsed.data.web?.results ?? [];
    return mapPublicSearchHits(items, maxResults, (item) => ({
      url: item.url,
      title: item.title,
      snippet: [item.description, ...(item.extra_snippets ?? [])]
        .filter((part): part is string => Boolean(part?.trim()))
        .join("\n"),
    }));
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    return this.reader.fetch(request, context);
  }
}
