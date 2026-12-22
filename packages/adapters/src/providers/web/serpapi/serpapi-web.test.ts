import type { AdapterContext } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebProvider, resolveWebProviderKind } from "../../../web/web-provider-factory.js";
import { webSearchFromTool } from "../../../web/web-tools.js";
import type { SerpApiWebOptions } from "./serpapi-web.js";
import { SerpApiWebProvider } from "./serpapi-web.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];
const reader = createWebProvider("fake");
const serpApiProvider = (options: SerpApiWebOptions) => new SerpApiWebProvider(reader, options);

afterEach(() => vi.unstubAllEnvs());

describe("SerpApiWebProvider", () => {
  it("queries SerpAPI with configured engine and maps organic results", async () => {
    vi.stubEnv("SERPAPI_API_KEY", "serp-secret-key");
    vi.stubEnv("SERPAPI_ENGINE", "bing");
    let requestedUrl = "";
    const fetchMock: typeof fetch = async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          organic_results: [
            {
              link: "https://example.test/serp",
              title: "Serp Result",
              snippet: "Serp snippet",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = createWebProvider(resolveWebProviderKind({ WEB_PROVIDER: "serpapi" }), {
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    expect(provider.describe().id).toBe("serpapi");

    expect(
      await webSearchFromTool(provider, context, { query: "test query", maxResults: 4 }),
    ).toEqual({
      results: [
        {
          url: "https://example.test/serp",
          title: "Serp Result",
          snippet: "Serp snippet",
        },
      ],
    });
    const parsed = new URL(requestedUrl);
    expect(parsed.origin + parsed.pathname).toBe("https://serpapi.com/search.json");
    expect(parsed.searchParams.get("engine")).toBe("bing");
    expect(parsed.searchParams.get("q")).toBe("test query");
    expect(parsed.searchParams.get("num")).toBe("4");
    expect(parsed.searchParams.get("api_key")).toBe("serp-secret-key");
  });

  it("redacts SERPAPI_API_KEY from transport and API errors", async () => {
    const secret = "serp_secret_value_123";
    const provider = serpApiProvider({
      apiKey: secret,
      fetch: async () => {
        throw new Error(`request to https://serpapi.com/search.json?api_key=${secret} timed out`);
      },
      resolveHostname: publicResolver,
    });

    const err = await provider.search({ query: "test" }, context).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(secret);
    expect((err as Error).message).toContain("[redacted]");
  });

  it("types the answers a provider chain moves on from, without the key", async () => {
    const secret = "serp_secret_value_123";
    const failure = (fetchImpl: typeof fetch) =>
      serpApiProvider({ apiKey: secret, fetch: fetchImpl, resolveHostname: publicResolver })
        .search({ query: "test" }, context)
        .catch((error: unknown) => error as Error);

    const busy = await failure(
      async () => new Response("", { status: 429, headers: { "retry-after": "12" } }),
    );
    expect(busy).toBeInstanceOf(WebProviderBusyError);
    expect(busy).toMatchObject({ retryAfterMs: 12_000 });

    const timedOut = await failure(async () => {
      throw new DOMException(`GET ?api_key=${secret} timed out`, "TimeoutError");
    });
    expect(timedOut).toMatchObject({ name: "TimeoutError" });
    expect(String((timedOut as Error).message)).not.toContain(secret);
  });
});
