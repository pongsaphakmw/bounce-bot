import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemberWebProvider,
  createWebProvider,
  resolveWebProviderKind,
} from "./web-provider-factory.js";

const context = { signal: new AbortController().signal } as AdapterContext;
const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

beforeEach(() => {
  for (const name of ["BRAVE_API_KEY", "BRAVE_SEARCH_BASE_URL", "WEB_SEARCH_API_KEY"])
    vi.stubEnv(name, "");
});
afterEach(() => vi.unstubAllEnvs());

/** The search request a provider sends, answered with no results. */
async function searchRequest(kind: string) {
  const requests: Request[] = [];
  const provider = createWebProvider(kind, {
    resolveHostname: publicResolver,
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ web: { results: [] }, grounding: { generic: [] } });
    },
  });
  await provider.search({ query: "q" }, context);
  const [request] = requests;
  return {
    method: request?.method,
    url: request && new URL(request.url).origin + new URL(request.url).pathname,
    key: request?.headers.get("x-subscription-token"),
  };
}

describe("resolveWebProviderKind", () => {
  it("resolves a comma-separated chain once per provider and honors WEB_FALLBACK_KEYLESS", () => {
    const kindOf = (WEB_PROVIDER?: string, WEB_FALLBACK_KEYLESS?: string) =>
      resolveWebProviderKind({ WEB_PROVIDER, WEB_FALLBACK_KEYLESS });
    expect(kindOf()).toBe("keyless-http");
    expect(kindOf(" brave , firecrawl , brave ")).toBe("brave,firecrawl");
    expect(kindOf("brave,serpapi", "true")).toBe("brave,serpapi,keyless-http");
    expect(kindOf("exa,keyless", "true")).toBe("exa,keyless-http");
    expect(kindOf("fake", "true")).toBe("fake");
  });
});

describe("the Brave provider's two keys", () => {
  it("keeps BRAVE_API_KEY and BRAVE_SEARCH_BASE_URL on the Web Search API", async () => {
    vi.stubEnv("BRAVE_API_KEY", "own-key");
    vi.stubEnv("WEB_SEARCH_API_KEY", "shared-key");
    expect(await searchRequest("brave")).toEqual({
      method: "GET",
      url: "https://api.search.brave.com/res/v1/web/search",
      key: "own-key",
    });
    vi.stubEnv("BRAVE_SEARCH_BASE_URL", "https://brave.example.test/search");
    expect(await searchRequest("brave")).toMatchObject({
      url: "https://brave.example.test/search",
    });
    // Its own key leaves the shared one to Exa.
    expect(() => createWebProvider("brave,exa")).not.toThrow();
  });

  it("uses WEB_SEARCH_API_KEY on the LLM Context API otherwise", async () => {
    vi.stubEnv("WEB_SEARCH_API_KEY", "shared-key");
    expect(await searchRequest("brave")).toEqual({
      method: "POST",
      url: "https://api.search.brave.com/res/v1/llm/context",
      key: "shared-key",
    });
  });
});

describe("createMemberWebProvider", () => {
  it("never sends a key to a private address a member entered", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const kind of ["brave", "firecrawl"] as const) {
      const provider = createMemberWebProvider(
        [{ kind, apiKey: "member-key", baseUrl: "http://10.0.0.8/" }, { kind: "keyless-http" }],
        { fetch, resolveHostname: publicResolver },
      );
      await expect(provider.search({ query: "q" }, context)).rejects.toThrow("private");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not read a refused page through the next provider", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = createMemberWebProvider(
      [{ kind: "firecrawl", apiKey: "member-key" }, { kind: "keyless-http" }],
      { fetch, resolveHostname: async () => [{ address: "10.0.0.1", family: 4 }] },
    );
    await expect(provider.fetch({ url: "https://intranet.test/" }, context)).rejects.toThrow(
      "private",
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
