import type { AdapterContext, WebProvider } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  describeUserWebSearch,
  parseSearchSecret,
  resolveUserWebProvider,
  serializeSearchSecret,
} from "./user-web-provider.js";

function fakeWebProvider(id: string): WebProvider {
  return {
    describe: () => ({
      id,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: id === "keyless-http",
        native: false,
        readability: true,
      },
    }),
    search: vi.fn(async () => []),
    fetch: vi.fn(async (req) => ({ url: req.url, title: "", text: "", truncated: false })),
  };
}

describe("resolveUserWebProvider", () => {
  it("falls back to the deployment provider when the user has no saved choices", async () => {
    const fallback = fakeWebProvider("deployment-default");
    const prisma = {
      userSearchProviderChoice: { findMany: vi.fn(async () => []) },
      userSearchCredential: { findMany: vi.fn(async () => []) },
      secret: { findMany: vi.fn(async () => []) },
    };
    const result = await resolveUserWebProvider(
      { prisma: prisma as never, secretStore: { load: vi.fn() } },
      "user-1",
      fallback,
    );
    expect(result.provider).toBe(fallback);
    expect(result.redact).toEqual([]);
  });

  it.each([
    { answer: "too many requests", brave: 429, firecrawl: 429 },
    { answer: "a bad key or no credit", brave: 401, firecrawl: 402 },
  ])("tries a user's providers in order after $answer, and redacts keys", async (status) => {
    const fallback = fakeWebProvider("deployment-default");
    const prisma = {
      userSearchProviderChoice: {
        findMany: vi.fn(async () => [
          { userId: "user-1", position: 0, provider: "brave" },
          { userId: "user-1", position: 1, provider: "firecrawl" },
          { userId: "user-1", position: 2, provider: "keyless-http" },
        ]),
      },
      userSearchCredential: {
        findMany: vi.fn(async () => [
          {
            id: "c1",
            userId: "user-1",
            provider: "brave",
            secretId: "s1",
            baseUrl: null,
            engine: null,
          },
          {
            id: "c2",
            userId: "user-1",
            provider: "firecrawl",
            secretId: "s2",
            baseUrl: "https://fc.example.test",
            engine: null,
          },
        ]),
      },
      secret: {
        findMany: vi.fn(async () => [
          { id: "s1", ciphertext: "cipher-1" },
          { id: "s2", ciphertext: "cipher-2" },
        ]),
      },
    };
    const secretStore = {
      load: vi.fn(async (_ref: string, id: unknown) =>
        id === "s1"
          ? serializeSearchSecret({ apiKey: "brave-secret-key" })
          : serializeSearchSecret({ apiKey: "firecrawl-secret-key" }),
      ),
    };

    const calls: Array<[string, string | null]> = [];
    const result = await resolveUserWebProvider(
      { prisma: prisma as never, secretStore },
      "user-1",
      fallback,
      {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (input, init) => {
          const { hostname } = new URL(String(input));
          const headers = new Headers(init?.headers);
          calls.push([
            hostname,
            headers.get("x-subscription-token") ?? headers.get("authorization"),
          ]);
          if (hostname === "api.search.brave.com")
            return new Response("", { status: status.brave });
          if (hostname === "fc.example.test") return new Response("", { status: status.firecrawl });
          return new Response(
            '<div class="result"><a class="result__a" href="https://example.test/">Hit</a></div>',
          );
        },
      },
    );

    const context = { signal: new AbortController().signal } as AdapterContext;
    expect(await result.provider.search({ query: "q" }, context)).toMatchObject([{ title: "Hit" }]);
    expect(calls).toEqual([
      ["api.search.brave.com", "brave-secret-key"],
      ["fc.example.test", "Bearer firecrawl-secret-key"],
      ["html.duckduckgo.com", null],
    ]);
    expect(result.redact).toEqual(["brave-secret-key", "firecrawl-secret-key"]);
  });

  it("skips choices whose credential fails to decrypt and uses remaining ones", async () => {
    const fallback = fakeWebProvider("deployment-default");
    const prisma = {
      userSearchProviderChoice: {
        findMany: vi.fn(async () => [
          { userId: "user-1", position: 0, provider: "brave" },
          { userId: "user-1", position: 1, provider: "serpapi" },
        ]),
      },
      userSearchCredential: {
        findMany: vi.fn(async () => [
          {
            id: "c1",
            userId: "user-1",
            provider: "brave",
            secretId: "s1",
            baseUrl: null,
            engine: null,
          },
          {
            id: "c2",
            userId: "user-1",
            provider: "serpapi",
            secretId: "s2",
            baseUrl: null,
            engine: "bing",
          },
        ]),
      },
      secret: {
        findMany: vi.fn(async () => [
          { id: "s1", ciphertext: "cipher-1" },
          { id: "s2", ciphertext: "cipher-2" },
        ]),
      },
    };
    const secretStore = {
      load: vi.fn(async (_ref: string, id: unknown) => {
        if (id === "s1") throw new Error("decryption failed");
        return serializeSearchSecret({ apiKey: "serpapi-secret-key" });
      }),
    };

    const result = await resolveUserWebProvider(
      { prisma: prisma as never, secretStore },
      "user-1",
      fallback,
    );

    expect(result.provider.describe().id).toBe("serpapi");
    expect(result.redact).toEqual(["serpapi-secret-key"]);
    expect(parseSearchSecret(serializeSearchSecret({ apiKey: "abc" }))).toEqual({ apiKey: "abc" });
  });
});

describe("describeUserWebSearch", () => {
  const prismaWith = (choices: string[], connected: string[]) =>
    ({
      userSearchProviderChoice: {
        findMany: vi.fn(async () => choices.map((provider, position) => ({ provider, position }))),
      },
      userSearchCredential: {
        findMany: vi.fn(async () => connected.map((provider) => ({ provider }))),
      },
    }) as never;

  it("lists only the user's choices that a run can use", async () => {
    await expect(
      describeUserWebSearch(prismaWith(["serpapi", "brave", "keyless-http"], ["brave"]), "user-1"),
    ).resolves.toEqual({
      source: "account settings",
      order: ["Brave Search", "Keyless HTTP (Built-in)"],
      connected: ["Brave Search"],
    });
  });

  it("names the server default chain when the user chose nothing usable", async () => {
    const env = { WEB_PROVIDER: "firecrawl,brave", WEB_FALLBACK_KEYLESS: "true" };
    await expect(describeUserWebSearch(prismaWith([], ["brave"]), "user-1", env)).resolves.toEqual({
      source: "server default",
      order: ["Firecrawl", "Brave Search", "Keyless HTTP (Built-in)"],
      connected: ["Brave Search"],
    });
  });
});
