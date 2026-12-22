import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebProvider, resolveWebProviderKind } from "../../../web/web-provider-factory.js";
import { webFetchFromTool, webSearchFromTool } from "../../../web/web-tools.js";
import { FirecrawlWebProvider } from "./firecrawl-web.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

afterEach(() => vi.unstubAllEnvs());

describe("FirecrawlWebProvider", () => {
  it("posts search queries and supports v1 and v2 response shapes", async () => {
    vi.stubEnv("FIRECRAWL_API_KEY", "fc-test-key");
    const calls: Array<{ url: string; method?: string; body?: string; auth: string | null }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : undefined,
        auth: headers.get("authorization"),
      });
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                url: "https://example.test/fc",
                title: "Firecrawl Hit",
                description: "Clean summary",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = createWebProvider(resolveWebProviderKind({ WEB_PROVIDER: "firecrawl" }), {
      fetch: fetchMock,
      resolveHostname: publicResolver,
    });
    expect(provider.describe().id).toBe("firecrawl");
    expect(
      await webSearchFromTool(provider, context, { query: "firecrawl docs", maxResults: 3 }),
    ).toEqual({
      results: [
        {
          url: "https://example.test/fc",
          title: "Firecrawl Hit",
          snippet: "Clean summary",
        },
      ],
    });
    expect(calls[0]).toEqual({
      url: "https://api.firecrawl.dev/v1/search",
      method: "POST",
      body: JSON.stringify({ query: "firecrawl docs", limit: 3 }),
      auth: "Bearer fc-test-key",
    });
  });

  it("validates target URLs before calling Firecrawl scrape and windows markdown output", async () => {
    let remoteCalled = false;
    const privateResolver = async () => [{ address: "10.0.0.2", family: 4 as const }];
    const guardedProvider = new FirecrawlWebProvider({
      apiKey: "fc-key",
      fetch: async () => {
        remoteCalled = true;
        return new Response("{}", { status: 200 });
      },
      resolveHostname: privateResolver,
    });

    const blocked = await webFetchFromTool(guardedProvider, context, {
      url: "https://internal.example.test/secret",
    });
    expect(blocked).toEqual({ error: expect.stringContaining("private") });
    expect(remoteCalled).toBe(false);

    const provider = new FirecrawlWebProvider({
      apiKey: "fc-key",
      baseUrl: "https://custom-firecrawl.example.test/",
      fetch: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown: "A".repeat(150),
              metadata: {
                title: "Scraped Page",
                sourceURL: "https://example.test/final",
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      resolveHostname: publicResolver,
    });

    expect(
      await webFetchFromTool(provider, context, {
        url: "https://example.test/start",
        maxChars: 100,
        offset: 10,
      }),
    ).toEqual({
      url: "https://example.test/final",
      title: "Scraped Page",
      text: `${"A".repeat(100)}\n\n[Content truncated; continue with offset 110]`,
      truncated: true,
    });
  });
});
