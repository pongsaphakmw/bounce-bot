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
  for (const name of [
    "BRAVE_API_KEY",
    "BRAVE_SEARCH_BASE_URL",
    "WEB_SEARCH_API_KEY",
    "FIRECRAWL_BASE_URL",
  ])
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

describe("a provider that refuses its key or account", () => {
  const DUCKDUCKGO = "html.duckduckgo.com";
  const PAGE = "https://example.test/page";
  const HIT = '<div class="result"><a class="result__a" href="https://example.test/">Hit</a></div>';

  /** Every hosted service answers with `status`; DuckDuckGo and the page itself answer normally. */
  function refusingWeb(kind: string, status: number, pageStatus = 200, body = "refused") {
    const hosts = new Set<string>();
    const provider = createWebProvider(kind, {
      resolveHostname: publicResolver,
      fetch: async (input, init) => {
        const { url } = new Request(input, init);
        const { hostname } = new URL(url);
        hosts.add(hostname);
        if (hostname === DUCKDUCKGO) return new Response(HIT);
        if (url === PAGE)
          return new Response(`<title>Page</title><p>${"Direct text. ".repeat(40)}</p>`, {
            status: pageStatus,
            headers: { "content-type": "text/html" },
          });
        return new Response(body, { status });
      },
    });
    return { provider, hosts };
  }

  beforeEach(() => {
    for (const name of [
      "BRAVE_API_KEY",
      "FIRECRAWL_API_KEY",
      "SERPAPI_API_KEY",
      "WEB_SEARCH_API_KEY",
      "PARALLEL_API_KEY",
      "KEENABLE_API_KEY",
    ])
      vi.stubEnv(name, "rejected-key");
  });

  const kinds = ["brave", "firecrawl", "serpapi", "exa", "octen", "parallel", "keenable"];
  it.each(kinds.flatMap((kind) => [401, 402, 403].map((status) => ({ kind, status }))))(
    "searches on after $kind answers HTTP $status, in a list and with WEB_FALLBACK_KEYLESS",
    async ({ kind, status }) => {
      for (const env of [
        { WEB_PROVIDER: `${kind},keyless-http` },
        { WEB_PROVIDER: kind, WEB_FALLBACK_KEYLESS: "true" },
      ]) {
        const { provider, hosts } = refusingWeb(resolveWebProviderKind(env), status);
        expect(await provider.search({ query: "q" }, context)).toMatchObject([{ title: "Hit" }]);
        expect(hosts.size).toBe(2);
      }
      // On its own, the provider's refusal is the answer.
      const alone = refusingWeb(kind, status);
      await expect(alone.provider.search({ query: "q" }, context)).rejects.toThrow();
      expect(alone.hosts.has(DUCKDUCKGO)).toBe(false);
    },
  );

  // Brave answers HTTP 422 both for a key it does not know and for a query it cannot read.
  describe.each([
    { api: "Web Search", key: "BRAVE_API_KEY" },
    { api: "LLM Context", key: "WEB_SEARCH_API_KEY" },
  ])("on Brave's $api API", ({ key }) => {
    const answer = (code: string) =>
      JSON.stringify({ type: "ErrorResponse", error: { status: 422, code, detail: "No." } });
    beforeEach(() => {
      vi.stubEnv("BRAVE_API_KEY", "");
      vi.stubEnv("WEB_SEARCH_API_KEY", "");
      vi.stubEnv(key, "rejected-key");
    });

    it("searches on after HTTP 422 says the key is invalid", async () => {
      const body = answer("SUBSCRIPTION_TOKEN_INVALID");
      const { provider, hosts } = refusingWeb("brave,keyless-http", 422, 200, body);
      expect(await provider.search({ query: "q" }, context)).toMatchObject([{ title: "Hit" }]);
      expect([...hosts]).toEqual(["api.search.brave.com", DUCKDUCKGO]);
      await expect(
        refusingWeb("brave", 422, 200, body).provider.search({ query: "q" }, context),
      ).rejects.toThrow("HTTP 422");
    });

    it.each([
      ["another code", answer("VALIDATION")],
      ["a body that is not JSON", "SUBSCRIPTION_TOKEN_INVALID"],
      ["a body without a code", "{}"],
    ])("ends the search on HTTP 422 with %s", async (_name, body) => {
      const { provider, hosts } = refusingWeb("brave,keyless-http", 422, 200, body);
      await expect(provider.search({ query: "q" }, context)).rejects.toThrow("HTTP 422");
      expect([...hosts]).toEqual(["api.search.brave.com"]);
    });
  });

  it.each(["firecrawl", "parallel", "keenable"])(
    "reads the page directly in a chain when %s refuses the key",
    async (kind) => {
      const { provider } = refusingWeb(`${kind},keyless-http`, 401);
      expect((await provider.fetch({ url: PAGE }, context)).text).toContain("Direct text.");
      await expect(refusingWeb(kind, 401).provider.fetch({ url: PAGE }, context)).rejects.toThrow();
    },
  );

  it.each([401, 403])("does not send on a page that itself answers HTTP %i", async (status) => {
    const { provider, hosts } = refusingWeb("keyless-http,firecrawl", 200, status);
    await expect(provider.fetch({ url: PAGE }, context)).rejects.toThrow(`HTTP ${status}`);
    expect([...hosts]).toEqual(["example.test"]);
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
