import type { AdapterContext } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebProvider, resolveWebProviderKind } from "../../../web/web-provider-factory.js";
import { webFetchFromTool, webSearchFromTool } from "../../../web/web-tools.js";
import type { BraveSearchApiOptions } from "./brave-search-api.js";
import { BraveSearchApiProvider } from "./brave-search-api.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];
const braveProvider = (options: BraveSearchApiOptions) =>
  new BraveSearchApiProvider(createWebProvider("fake"), options);

afterEach(() => vi.unstubAllEnvs());

describe("BraveSearchApiProvider", () => {
  it("queries Brave Search API with subscription header and maps public hits", async () => {
    vi.stubEnv("BRAVE_API_KEY", " test-brave-key ");
    const requests: Array<{ url: string; headers: Headers }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response(
        JSON.stringify({
          web: {
            results: [
              {
                url: "https://example.test/one",
                title: "  First Result  ",
                description: "Primary summary",
                extra_snippets: ["Extra detail"],
              },
              {
                url: "https://user:pass@example.test/secret",
                title: "Ignored credentials URL",
                description: "Should be filtered out",
              },
              {
                url: "https://example.test/two",
                title: "Second Result",
                description: "Second summary",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = createWebProvider(resolveWebProviderKind({ WEB_PROVIDER: "brave" }), {
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    expect(provider.describe().id).toBe("brave");

    const result = await webSearchFromTool(provider, context, {
      query: "rakazo search",
      maxResults: 2,
    });
    expect(result).toEqual({
      results: [
        {
          url: "https://example.test/one",
          title: "First Result",
          snippet: "Primary summary\nExtra detail",
        },
        {
          url: "https://example.test/two",
          title: "Second Result",
          snippet: "Second summary",
        },
      ],
    });
    expect(requests).toHaveLength(1);
    const parsedUrl = new URL(requests[0]!.url);
    expect(parsedUrl.origin + parsedUrl.pathname).toBe(
      "https://api.search.brave.com/res/v1/web/search",
    );
    expect(parsedUrl.searchParams.get("q")).toBe("rakazo search");
    expect(parsedUrl.searchParams.get("count")).toBe("2");
    expect(requests[0]!.headers.get("x-subscription-token")).toBe("test-brave-key");
  });

  it("fails clearly when BRAVE_API_KEY is missing and never leaks keys on HTTP errors", async () => {
    vi.stubEnv("BRAVE_API_KEY", "");
    const missingKeyProvider = braveProvider({
      fetch: async () => new Response("{}", { status: 200 }),
      resolveHostname: publicResolver,
    });
    await expect(missingKeyProvider.search({ query: "hello" }, context)).rejects.toThrow(
      "BRAVE_API_KEY is required",
    );

    const errorProvider = braveProvider({
      apiKey: "super-secret-brave-token",
      fetch: async () => new Response("rate limited", { status: 429 }),
      resolveHostname: publicResolver,
    });
    const error = await errorProvider
      .search({ query: "hello" }, context)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    // The typed busy error is what moves a provider chain on to the next provider.
    expect(error).toBeInstanceOf(WebProviderBusyError);
    expect((error as Error).message).not.toContain("super-secret-brave-token");

    const refused = braveProvider({
      apiKey: "super-secret-brave-token",
      fetch: async () => new Response("no", { status: 401 }),
      resolveHostname: publicResolver,
    });
    await expect(refused.search({ query: "hello" }, context)).rejects.toThrow(
      "Brave search failed with HTTP 401",
    );
  });

  it("fetches pages using local Readability with SSRF protection", async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(
        "<html><head><title>Brave Fetch</title></head><body><p>Readable content here.</p></body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    vi.stubEnv("BRAVE_API_KEY", "k");
    const provider = createWebProvider("brave", {
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    expect(
      await webFetchFromTool(provider, context, {
        url: "https://example.test/page",
        maxChars: 200,
      }),
    ).toEqual({
      url: "https://example.test/page",
      title: "Brave Fetch",
      text: "Readable content here.",
      truncated: false,
    });
  });
});
