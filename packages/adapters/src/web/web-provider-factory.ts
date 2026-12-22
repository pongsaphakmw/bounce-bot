import type { WebProvider } from "@rakazo/adapter-kit";
import type { ConnectableSearchProviderId } from "@rakazo/contracts";
import { BraveSearchApiProvider } from "../providers/web/brave/brave-search-api.js";
import { FakeWebProvider } from "../providers/web/fake/fake-web.js";
import { FirecrawlWebProvider } from "../providers/web/firecrawl/firecrawl-web.js";
import { KeenableWebProvider } from "../providers/web/keenable/keenable-web.js";
import { KeylessHttpWebProvider } from "../providers/web/keyless-http/keyless-http-web.js";
import { ParallelWebProvider } from "../providers/web/parallel/parallel-web.js";
import { SerpApiWebProvider } from "../providers/web/serpapi/serpapi-web.js";
import type { JsonWebSearch } from "./json-web-search.js";
import { webWithJsonSearch } from "./json-web-search.js";
import { webWithFetchFallback, webWithProviderFallbacks } from "./web-fetch-fallback.js";

type WebProviderOptions = ConstructorParameters<typeof KeylessHttpWebProvider>[0];

type WebProviderSelection = {
  provider: WebProvider;
  reader: WebProvider;
  directFallback?: boolean;
  usesSharedSearchKey?: boolean;
};

/** A member's own key for a provider, used in place of the deployment's environment. */
type MemberSearchKey = { apiKey: string; baseUrl?: string; engine?: string };

export type MemberWebChoice =
  | { kind: "keyless-http" }
  | ({ kind: ConnectableSearchProviderId } & MemberSearchKey);

function normalizeProviderKind(raw: string): string {
  const kind = raw.trim().toLowerCase();
  return !kind || kind === "keyless" ? "keyless-http" : kind;
}

function parseProviderKinds(raw: string): string[] {
  const names = raw.split(",").filter((name) => name.trim());
  return [...new Set(names.map(normalizeProviderKind))];
}

/**
 * Pi 0.84 exposes no provider-neutral native-search API, so the default is keyless HTTP and core
 * runs with no hosted search vendor.
 */
export function resolveWebProviderKind(source: NodeJS.ProcessEnv = process.env): string {
  const kinds = parseProviderKinds(source.WEB_PROVIDER ?? "");
  if (kinds.length === 0) return "keyless-http";
  const fallbackKeyless = ["true", "1", "yes"].includes(
    source.WEB_FALLBACK_KEYLESS?.trim().toLowerCase() ?? "",
  );
  if (fallbackKeyless && !kinds.includes("keyless-http") && kinds.join() !== "fake")
    kinds.push("keyless-http");
  return kinds.join(",");
}

const WEB_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  brave: "Brave Search",
  exa: "Exa",
  fake: "Fake search",
  firecrawl: "Firecrawl",
  keenable: "Keenable",
  "keyless-http": "Keyless HTTP (Built-in)",
  octen: "Octen",
  parallel: "Parallel",
  searxng: "SearXNG",
  serpapi: "SerpAPI",
};

/** The name people know a web search backend by, for text the model may repeat to them. */
export function webProviderLabel(kind: string): string {
  const normalized = normalizeProviderKind(kind);
  return WEB_PROVIDER_LABELS[normalized] ?? normalized;
}

/** Compose the selected providers in order, retaining the single-provider defaults. */
export function createWebProvider(
  kind: string = resolveWebProviderKind(),
  options?: WebProviderOptions,
): WebProvider {
  const [primaryKind = "keyless-http", ...fallbackKinds] = parseProviderKinds(kind);
  const direct = new KeylessHttpWebProvider(options);
  return composeWebProviders(
    singleWebProvider(primaryKind, direct, options),
    fallbackKinds.map((name) => singleWebProvider(name, direct, options)),
    direct,
  );
}

/** A member's own providers, in the order they chose. */
export function createMemberWebProvider(
  [primary, ...fallbacks]: readonly [MemberWebChoice, ...MemberWebChoice[]],
  options?: WebProviderOptions,
): WebProvider {
  const direct = new KeylessHttpWebProvider(options);
  const select = (choice: MemberWebChoice): WebProviderSelection =>
    choice.kind === "keyless-http"
      ? { provider: direct, reader: direct }
      : searchKeyProvider(choice.kind, direct, options, choice);
  return composeWebProviders(select(primary), fallbacks.map(select), direct);
}

function composeWebProviders(
  primary: WebProviderSelection,
  fallbacks: readonly WebProviderSelection[],
  direct: WebProvider,
): WebProvider {
  if (!fallbacks.length) {
    return primary.directFallback
      ? webWithFetchFallback(primary.provider, direct)
      : primary.provider;
  }

  if ([primary, ...fallbacks].filter(({ usesSharedSearchKey }) => usesSharedSearchKey).length > 1) {
    throw new Error("Choose only one of Brave, Exa, or Octen per WEB_SEARCH_API_KEY");
  }
  const otherReaders = new Set([...fallbacks.map(({ reader }) => reader), direct]);
  otherReaders.delete(primary.reader);
  return webWithProviderFallbacks(
    [primary.provider, ...fallbacks.map(({ provider }) => provider)],
    [primary.reader, ...otherReaders],
    direct,
  );
}

/** Providers a member can connect with their own key. Without one, each reads its own environment. */
function searchKeyProvider(
  kind: ConnectableSearchProviderId,
  direct: WebProvider,
  options: WebProviderOptions,
  own?: MemberSearchKey,
): WebProviderSelection {
  const network = { fetch: options?.fetch, resolveHostname: options?.resolveHostname };
  switch (kind) {
    case "brave":
      return {
        provider: new BraveSearchApiProvider(direct, {
          ...network,
          apiKey: own?.apiKey,
          endpoint: own?.baseUrl,
        }),
        reader: direct,
      };
    case "firecrawl": {
      const provider = new FirecrawlWebProvider({
        ...network,
        apiKey: own?.apiKey,
        baseUrl: own?.baseUrl,
      });
      return { provider, reader: provider, directFallback: true };
    }
    case "serpapi":
      return {
        provider: new SerpApiWebProvider(direct, {
          ...network,
          apiKey: own?.apiKey,
          engine: own?.engine,
        }),
        reader: direct,
      };
  }
}

function singleWebProvider(
  kind: string,
  direct: WebProvider,
  options: WebProviderOptions,
): WebProviderSelection {
  const ownReader = (provider: WebProvider, directFallback = false): WebProviderSelection => ({
    provider,
    reader: provider,
    directFallback,
  });
  const jsonSearch = (
    load: () => Promise<JsonWebSearch>,
    usesSharedSearchKey: boolean,
  ): WebProviderSelection => ({
    provider: webWithJsonSearch({ id: kind, keyless: !usesSharedSearchKey }, direct, load, options),
    reader: direct,
    usesSharedSearchKey,
  });
  switch (kind) {
    case "parallel":
      return ownReader(new ParallelWebProvider(options), true);
    case "keenable":
      return ownReader(new KeenableWebProvider(options), true);
    case "brave":
      // Its own settings select Brave's Web Search API, which needs no shared key.
      if (process.env.BRAVE_API_KEY?.trim() || process.env.BRAVE_SEARCH_BASE_URL?.trim())
        return searchKeyProvider(kind, direct, options);
      return jsonSearch(
        async () => (await import("../providers/web/brave/brave-web.js")).braveSearch,
        true,
      );
    case "firecrawl":
    case "serpapi":
      return searchKeyProvider(kind, direct, options);
    case "exa":
      return jsonSearch(
        async () => (await import("../providers/web/exa/exa-web.js")).exaSearch,
        true,
      );
    case "octen":
      return jsonSearch(
        async () => (await import("../providers/web/octen/octen-web.js")).octenSearch,
        true,
      );
    case "searxng":
      return jsonSearch(
        async () => (await import("../providers/web/searxng/searxng-web.js")).searxngSearch,
        false,
      );
    case "fake":
      return ownReader(new FakeWebProvider());
    case "keyless-http":
      return ownReader(direct);
    default:
      throw new Error(`Unknown web provider "${kind}"`);
  }
}
