import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  AdapterContext,
  WebFetchProvider,
  WebFetchResult,
  WebProvider,
} from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { getLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  rethrowWebProviderBusy,
  WebProviderStatusError,
  webWithFetchFallback,
  webWithProviderFallbacks,
} from "./web-fetch-fallback.js";
import { WebHttpError } from "./web-ssrf.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const page = (text: string): WebFetchResult => ({
  url: "https://example.test/page",
  title: "Page",
  text,
  truncated: false,
});

function providers(primaryFetch: WebProvider["fetch"]) {
  const primary: WebProvider = {
    describe: () => ({
      id: "remote",
      contractVersion: "1",
      adapterVersion: "0",
      capabilities: { search: true, fetch: true, readability: true },
    }),
    search: vi.fn(async () => []),
    fetch: vi.fn(primaryFetch),
  };
  const direct: WebFetchProvider = {
    describe: primary.describe,
    fetch: vi.fn(async () => page("direct")),
  };
  return { primary, direct };
}

afterEach(() => vi.restoreAllMocks());

describe("web fetch fallback", () => {
  it("reads the page directly when the provider is busy, and skips it while it asked to wait", async () => {
    let now = 1_000;
    const { primary, direct } = providers(async () => {
      throw new WebProviderBusyError("busy", { retryAfterMs: 10_000 });
    });
    const web = webWithFetchFallback(primary, direct, () => now);
    const request = { url: "https://example.test/page" };

    expect(await web.fetch(request, context)).toEqual(page("direct"));
    now += 9_999;
    expect(await web.fetch(request, context)).toEqual(page("direct"));
    expect(primary.fetch).toHaveBeenCalledTimes(1);

    now += 1;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(2);
    expect(direct.fetch).toHaveBeenCalledTimes(3);
    expect(direct.fetch).toHaveBeenCalledWith(request, context);
  });

  it("waits a default time when the provider gave none, and never longer than the cap", async () => {
    let now = 0;
    let retryAfterMs: number | undefined;
    const { primary, direct } = providers(async () => {
      throw new WebProviderBusyError("busy", { retryAfterMs });
    });
    const web = webWithFetchFallback(primary, direct, () => now);
    const request = { url: "https://example.test/page" };

    await web.fetch(request, context);
    now = 30_000;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(2);

    retryAfterMs = 24 * 60 * 60_000;
    now = 60_000;
    await web.fetch(request, context);
    now += 5 * 60_000;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps the provider's answer and its other failures", async () => {
    const { primary, direct } = providers(async () => page("provider"));
    expect(
      await webWithFetchFallback(primary, direct).fetch({ url: "https://example.test" }, context),
    ).toEqual(page("provider"));

    const failing = providers(async () => {
      throw new Error("page not found");
    });
    await expect(
      webWithFetchFallback(failing.primary, failing.direct).fetch(
        { url: "https://example.test" },
        context,
      ),
    ).rejects.toThrow("page not found");
    expect(failing.direct.fetch).not.toHaveBeenCalled();
  });

  it("passes search and the description through", async () => {
    const { primary, direct } = providers(async () => page("provider"));
    const web = webWithFetchFallback(primary, direct);
    expect(web.describe().id).toBe("remote");
    await web.search({ query: "q" }, context);
    expect(primary.search).toHaveBeenCalledWith({ query: "q" }, context);
  });

  it("types only the HTTP answers that say to try later", () => {
    for (const status of [429, 503])
      expect(() => rethrowWebProviderBusy(new StreamableHTTPError(status, "later"))).toThrow(
        WebProviderBusyError,
      );
    const refused = new StreamableHTTPError(401, "no");
    expect(() => rethrowWebProviderBusy(refused)).toThrow(refused);
  });

  it("does not try a second search provider after the caller cancels", async () => {
    const controller = new AbortController();
    const first = providers(async () => page("first")).primary;
    const second = providers(async () => page("second")).primary;
    const cancelled = new Error("Request cancelled");
    first.search = async () => {
      controller.abort(cancelled);
      throw new WebProviderBusyError("busy");
    };
    const web = webWithProviderFallbacks([first, second], [first, second], second);
    await expect(web.search({ query: "q", signal: controller.signal }, context)).rejects.toBe(
      cancelled,
    );
    expect(second.search).not.toHaveBeenCalled();
  });

  it("discards a fallback page that finishes after the run is cancelled", async () => {
    const controller = new AbortController();
    const started = deferred();
    const reading = deferred<WebFetchResult>();
    const { primary } = providers(async () => {
      throw new WebProviderBusyError("Busy");
    });
    const direct = providers(() => {
      started.resolve();
      return reading.promise;
    }).primary;
    const web = webWithProviderFallbacks([primary], [primary, direct], direct);
    const pending = web.fetch(
      { url: "https://example.test/page" },
      { ...context, signal: controller.signal },
    );
    await started.promise;
    const cancelled = new Error("Run cancelled");
    controller.abort(cancelled);
    reading.resolve(page("late content"));
    await expect(pending).rejects.toBe(cancelled);
  });

  it("skips a timed-out remote page reader until its cooldown expires", async () => {
    let now = 1_000;
    const { primary, direct } = providers(async () => {
      throw new DOMException("Timed out", "TimeoutError");
    });
    const web = webWithProviderFallbacks([primary], [primary, direct], direct, () => now);
    const request = { url: "https://example.test/page" };
    expect(await web.fetch(request, context)).toEqual(page("direct"));
    now += 29_999;
    expect(await web.fetch(request, context)).toEqual(page("direct"));
    expect(primary.fetch).toHaveBeenCalledTimes(1);
    now += 1;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(2);
  });

  it("honors the last provider's retry delay when all search providers are busy", async () => {
    const first = providers(async () => page("first")).primary;
    const last = providers(async () => page("last")).primary;
    first.search = vi.fn().mockRejectedValue(new WebProviderBusyError("First is busy"));
    const rateLimit = new WebProviderBusyError("Last is busy", { retryAfterMs: 12_000 });
    last.search = vi.fn().mockRejectedValue(rateLimit);
    let now = 1_000;
    const web = webWithProviderFallbacks([first, last], [first, last], last, () => now);
    await expect(web.search({ query: "q" }, context)).rejects.toBe(rateLimit);
    now += 7_000;
    await expect(web.search({ query: "q" }, context)).rejects.toMatchObject({
      retryAfterMs: 5_000,
    });
    expect(first.search).toHaveBeenCalledTimes(1);
    expect(last.search).toHaveBeenCalledTimes(1);
    now += 5_000;
    await expect(web.search({ query: "q" }, context)).rejects.toBe(rateLimit);
    expect(last.search).toHaveBeenCalledTimes(2);
  });

  it("returns the retry guidance when a page origin is the last attempt", async () => {
    const { primary } = providers(async () => {
      throw new WebProviderBusyError("Busy");
    });
    const error = new WebHttpError(429, 8_000);
    const direct = providers(async () => {
      throw error;
    }).primary;
    const web = webWithProviderFallbacks([primary], [primary, direct], direct);
    await expect(web.fetch({ url: "https://example.test/page" }, context)).rejects.toMatchObject({
      code: "WEB_PROVIDER_BUSY",
      cause: error,
      retryAfterMs: 8_000,
    });
  });

  it("skips the remote reader when the same provider's search is rate limited", async () => {
    const { primary, direct } = providers(async () => page("remote"));
    primary.search = vi.fn().mockRejectedValue(new WebProviderBusyError("Rate limited"));
    const backup = providers(async () => page("backup")).primary;
    const web = webWithProviderFallbacks([primary, backup], [primary, direct], direct);
    await web.search({ query: "q" }, context);
    expect(await web.fetch({ url: "https://example.test/page" }, context)).toEqual(page("direct"));
    expect(primary.fetch).not.toHaveBeenCalled();
  });

  it.each([401, 402, 403])(
    "moves on from a provider that refuses its key or account with HTTP %i",
    async (status) => {
      const warn = vi.spyOn(getLogger(), "warn");
      const refuse = async () => {
        throw new WebProviderStatusError(status, `Search failed with HTTP ${status}`);
      };
      const { primary, direct } = providers(refuse);
      primary.search = vi.fn(refuse);
      const backup = providers(async () => page("backup")).primary;
      const web = webWithProviderFallbacks([primary, backup], [primary, direct], direct);
      const request = { url: "https://example.test/page" };

      expect(await web.search({ query: "q" }, context)).toEqual([]);
      expect(await web.fetch(request, context)).toEqual(page("direct"));
      const skipped = { "web.provider": "remote", "http.status": status };
      expect(warn.mock.calls).toEqual([
        ["web.search.provider_refused", skipped],
        ["web.fetch.provider_refused", skipped],
      ]);

      // A repaired key works on the next call.
      await web.search({ query: "q" }, context);
      expect(primary.search).toHaveBeenCalledTimes(2);
    },
  );

  it("shows the last provider's error when every provider fails", async () => {
    const refused = (status: number) => {
      const { primary } = providers(async () => page("unused"));
      const error = new WebProviderStatusError(status, `Search failed with HTTP ${status}`);
      primary.search = vi.fn().mockRejectedValue(error);
      return { provider: primary, error };
    };
    const busy = providers(async () => page("unused")).primary;
    busy.search = vi.fn().mockRejectedValue(new WebProviderBusyError("Busy"));
    const first = refused(401);
    const last = refused(402);
    const web = webWithProviderFallbacks(
      [first.provider, busy, last.provider],
      [first.provider],
      first.provider,
    );
    await expect(web.search({ query: "q" }, context)).rejects.toBe(last.error);
    // The busy provider is waiting, and the reason the others fail is still shown.
    await expect(web.search({ query: "q" }, context)).rejects.toBe(last.error);
    expect(busy.search).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])("does not skip a reader for a page's own HTTP %i", async (status) => {
    const error = new WebHttpError(status, undefined);
    const { primary, direct } = providers(async () => {
      throw error;
    });
    const web = webWithProviderFallbacks([primary], [direct, primary], direct);
    vi.mocked(direct.fetch).mockRejectedValue(error);
    await expect(web.fetch({ url: "https://example.test/page" }, context)).rejects.toBe(error);
    expect(primary.fetch).not.toHaveBeenCalled();
  });

  it("keeps a refused key as the error of a provider with no chain", async () => {
    const error = new WebProviderStatusError(401, "Search failed with HTTP 401");
    const { primary, direct } = providers(async () => {
      throw error;
    });
    await expect(
      webWithFetchFallback(primary, direct).fetch({ url: "https://example.test/page" }, context),
    ).rejects.toBe(error);
    expect(direct.fetch).not.toHaveBeenCalled();
  });
});
