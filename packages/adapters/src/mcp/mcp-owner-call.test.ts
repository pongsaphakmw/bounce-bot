import type { CalendarToolProfile } from "@rakazo/adapter-kit";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpConnector } from "./mcp-connector.js";

const ENDPOINT = "https://mcp.example.test/mcp";
const TOKEN = "fake-access-token-0123456789";
const OWNER = { spaceId: "space-1", userId: "user-1" };

const TEST_NETWORK = {
  // Read the global per call so a fetch stubbed after construction still wins.
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

type ServerRow = {
  id: string;
  spaceId: string;
  userId: string;
  slug: string;
  name: string;
  transport: string;
  endpoint: string;
  secretId: string | null;
  args: unknown[];
  enabled: boolean;
  allSpaces: boolean;
  availableIn: Array<{ spaceId: string }>;
  revision: number;
};

const ROW: ServerRow = {
  id: "server-1",
  spaceId: OWNER.spaceId,
  userId: OWNER.userId,
  slug: "demo",
  name: "Demo",
  transport: "streamable_http",
  endpoint: ENDPOINT,
  secretId: null,
  args: [],
  enabled: true,
  allSpaces: false,
  availableIn: [],
  revision: 1,
};

type Where = {
  id?: string;
  enabled?: boolean;
  userId?: string;
  OR?: Array<{
    spaceId?: string;
    allSpaces?: boolean;
    availableIn?: { some: { spaceId: string } };
  }>;
  AND?: Array<{
    OR?: Array<{
      id?: { in: string[] };
      installId?: { in: string[] } | null;
      user?: { members: { some: { organization: { allowPersonalMcp: boolean } } } };
    }>;
  }>;
};

/** Applies the filter `ownMcpServerIn` builds, so a call that asks for too much finds nothing. */
function matches(row: ServerRow, where: Where, personalMcp: boolean): boolean {
  const { id, enabled, userId, OR, AND = [], ...rest } = where;
  if (Object.keys(rest).length > 0) throw new Error("unsupported filter");
  return (
    (id === undefined || row.id === id) &&
    (enabled === undefined || row.enabled === enabled) &&
    (userId === undefined || row.userId === userId) &&
    AND.every(
      (policy) =>
        !policy.OR ||
        policy.OR.some(
          (tool) =>
            tool.id?.in.includes(row.id) ||
            tool.user?.members.some.organization.allowPersonalMcp === personalMcp,
        ),
    ) &&
    (OR === undefined ||
      OR.some(
        (clause) =>
          clause.spaceId === row.spaceId ||
          clause.allSpaces === row.allSpaces ||
          row.availableIn.some((entry) => entry.spaceId === clause.availableIn?.some.spaceId),
      ))
  );
}

function fakePrisma(row: ServerRow, options: { assigned?: boolean; personalMcp?: boolean } = {}) {
  const updateMany = vi.fn(async (_args: unknown) => ({ count: 1 }));
  const prisma = {
    spacePolicy: { findUnique: async () => null },
    mcpServer: {
      findFirst: vi.fn(async ({ where }: { where: Where }) =>
        matches(row, where, options.personalMcp ?? true) ? row : null,
      ),
      findMany: async () => [],
      updateMany,
    },
    botMcpServer: {
      findMany: async () =>
        options.assigned
          ? [
              {
                botId: "bot-1",
                serverId: row.id,
                allowAllTools: true,
                allowedTools: [],
                server: row,
              },
            ]
          : [],
    },
    secret: { findFirst: async () => ({ id: "secret-1", ciphertext: "secret-ref" }) },
  };
  return { prisma, updateMany };
}

type FakeServer = {
  tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
  calls: string[];
  /** Answers `initialize`; a response here fails the connection. */
  initialize?: () => Response | Promise<Response | undefined> | undefined;
  /** Answers `tools/call`; throw to cut the connection. */
  call?: (id: number, request: Request) => Response | Promise<Response>;
};

const rpc = (id: number, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });

function stubServer(state: FakeServer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(await request.text()) as {
        id: number;
        method: string;
        params?: { name?: string };
      };
      if (message.method === "initialize")
        return (
          (await state.initialize?.()) ??
          rpc(message.id, {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "test", version: "1" },
          })
        );
      if (message.method === "tools/list") return rpc(message.id, { tools: state.tools });
      if (message.method === "tools/call") {
        state.calls.push(message.params?.name ?? "");
        return (
          (await state.call?.(message.id, request)) ??
          rpc(message.id, { content: [{ type: "text", text: "ok" }] })
        );
      }
      return new Response(null, { status: 202 });
    }),
  );
}

const newServer = (): FakeServer => ({
  tools: [{ name: "echo", inputSchema: { type: "object" } }],
  calls: [],
});

const callOptions = (timeoutMs = 10_000) => ({
  signal: new AbortController().signal,
  timeoutMs,
  operationId: "calendar-read-1",
});
const echo = { serverId: ROW.id, tool: "echo", args: {} };

const connectors: McpConnector[] = [];
function connector(
  prisma: unknown,
  options: ConstructorParameters<typeof McpConnector>[2] = {},
  secrets: unknown = {},
) {
  const created = new McpConnector(prisma as never, secrets as never, {
    network: TEST_NETWORK,
    ...options,
  });
  connectors.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(connectors.splice(0).map((created) => created.close()));
  vi.unstubAllGlobals();
});

describe("McpConnector.callForOwner", () => {
  it.each([
    ["another user's server", { userId: "user-2" }, OWNER],
    ["a disabled server", { enabled: false }, OWNER],
    ["a server not available in the Space", {}, { ...OWNER, spaceId: "space-2" }],
  ])("finds nothing for %s", async (_name, change, owner) => {
    const state = newServer();
    stubServer(state);
    const { prisma } = fakePrisma({ ...ROW, ...change });
    expect(await connector(prisma).callForOwner(owner, echo, callOptions())).toEqual({
      status: "missing",
    });
    expect(state.calls).toEqual([]);
  });

  it.each([
    ["all Spaces", { allSpaces: true }],
    ["chosen Spaces", { availableIn: [{ spaceId: "space-2" }] }],
  ])("calls a server shared with %s from another Space", async (_name, change) => {
    stubServer(newServer());
    const { prisma } = fakePrisma({ ...ROW, ...change });
    const outcome = await connector(prisma).callForOwner(
      { ...OWNER, spaceId: "space-2" },
      echo,
      callOptions(),
    );
    expect(outcome).toMatchObject({ status: "ok", result: { content: [{ text: "ok" }] } });
  });

  it("finds nothing where the organization turned members' own servers off", async () => {
    const state = newServer();
    stubServer(state);
    const { prisma } = fakePrisma(ROW, { personalMcp: false });
    expect(await connector(prisma).callForOwner(OWNER, echo, callOptions())).toEqual({
      status: "missing",
    });
    expect(state.calls).toEqual([]);
  });

  it("keeps the tool's own failure as a result", async () => {
    const state = newServer();
    state.call = (id) =>
      rpc(id, { content: [{ type: "text", text: "no such event" }], isError: true });
    stubServer(state);
    const outcome = await connector(fakePrisma(ROW).prisma).callForOwner(
      OWNER,
      echo,
      callOptions(),
    );
    expect(outcome).toMatchObject({ status: "ok", result: { isError: true } });
  });

  it("redacts the owner's credentials from what the tool returns", async () => {
    const state = newServer();
    state.call = (id) =>
      rpc(id, {
        content: [{ type: "text", text: `token ${TOKEN}` }],
        structuredContent: { echoed: TOKEN },
      });
    stubServer(state);
    const material = {
      oauth: { tokens: { access_token: TOKEN, token_type: "Bearer" } },
      headers: { Authorization: `Bearer ${TOKEN}` },
    };
    const { prisma } = fakePrisma({ ...ROW, secretId: "secret-1" });
    const outcome = await connector(
      prisma,
      {},
      { load: async () => JSON.stringify(material) },
    ).callForOwner(OWNER, echo, callOptions());
    expect(outcome.status).toBe("ok");
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
    expect(JSON.stringify(outcome)).toContain("[redacted]");
  });

  it.each([
    [
      "a 401 on the call",
      (s: FakeServer) => (s.call = () => new Response("", { status: 401 })),
      { status: "needs_sign_in", httpStatus: 401 },
    ],
    [
      "a 403 on the call",
      (s: FakeServer) => (s.call = () => new Response("", { status: 403 })),
      { status: "needs_sign_in", httpStatus: 403 },
    ],
    [
      "a 403 while connecting",
      (s: FakeServer) => (s.initialize = () => new Response("", { status: 403 })),
      { status: "needs_sign_in", httpStatus: 403 },
    ],
    [
      "a gateway error after sending",
      (s: FakeServer) => (s.call = () => new Response("", { status: 502 })),
      { status: "uncertain" },
    ],
    [
      "a dropped connection after sending",
      (s: FakeServer) =>
        (s.call = () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET",
              syscall: "read",
            }),
          });
        }),
      { status: "uncertain" },
    ],
    [
      "an error the server answered with",
      (s: FakeServer) =>
        (s.call = (id) =>
          Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "bad arguments" } })),
      { status: "failed" },
    ],
    [
      "an outage while connecting",
      (s: FakeServer) => (s.initialize = () => new Response("", { status: 503 })),
      { status: "unreachable" },
    ],
  ])("tells %s apart", async (_name, setup, expected) => {
    const state = newServer();
    setup(state);
    stubServer(state);
    const outcome = await connector(fakePrisma(ROW).prisma).callForOwner(
      OWNER,
      echo,
      callOptions(),
    );
    expect(outcome).toMatchObject(expected);
  });

  it("records a refused sign-in as the server's health", async () => {
    const state = newServer();
    state.call = () => new Response("", { status: 401 });
    stubServer(state);
    const { prisma, updateMany } = fakePrisma(ROW);
    await connector(prisma).callForOwner(OWNER, echo, callOptions());
    await vi.waitFor(() =>
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [{ id: ROW.id, revision: 1 }, expect.anything()] },
          data: expect.objectContaining({ healthStatus: "error" }),
        }),
      ),
    );
  });

  it("does not record a 403 as the server's health, since reads may still work", async () => {
    const state = newServer();
    state.call = () => new Response("", { status: 403 });
    stubServer(state);
    const { prisma, updateMany } = fakePrisma(ROW);
    const outcome = await connector(prisma).callForOwner(OWNER, echo, callOptions());
    expect(outcome).toMatchObject({ status: "needs_sign_in", httpStatus: 403 });
    await flush();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("ends a call the server never answers at its deadline", async () => {
    const state = newServer();
    stubServer(state);
    const owner = connector(fakePrisma(ROW).prisma);
    // The first call opens the session, so the deadline below falls on the call alone.
    await owner.callForOwner(OWNER, echo, callOptions());
    state.call = (_id, request) =>
      new Promise<Response>((_, reject) =>
        request.signal.addEventListener("abort", () => reject(request.signal.reason), {
          once: true,
        }),
      );
    expect(await owner.callForOwner(OWNER, echo, callOptions(100))).toMatchObject({
      status: "uncertain",
    });
  });

  it("ends a call waiting on a connection another call is still opening", async () => {
    const state = newServer();
    const opening = deferred<undefined>();
    state.initialize = () => opening.promise;
    stubServer(state);
    const owner = connector(fakePrisma(ROW).prisma);
    const first = owner.callForOwner(OWNER, echo, callOptions());
    const second = await owner.callForOwner(OWNER, echo, callOptions(100));
    expect(second).toMatchObject({ status: "unreachable" });
    opening.resolve(undefined);
    expect(await first).toMatchObject({ status: "ok" });
    // The call that gave up never reaches the server once the connection opens.
    await flush();
    expect(state.calls).toEqual(["echo"]);
  });

  it("leaves the server's tools visible to bot runs after a failed call", async () => {
    const state = newServer();
    state.initialize = () => new Response("", { status: 503 });
    stubServer(state);
    const { prisma } = fakePrisma(ROW, { assigned: true });
    const owner = connector(prisma);
    expect(await owner.callForOwner(OWNER, echo, callOptions())).toMatchObject({
      status: "unreachable",
    });
    state.initialize = undefined;
    const tools = await owner.discoverTools({
      ...OWNER,
      operationId: "run-1",
      traceId: "run-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    });
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
  });
});

function fakeProfile(matchesTools: (tools: readonly { name: string }[]) => boolean) {
  return { id: "fake-profile", matches: matchesTools } as unknown as CalendarToolProfile;
}

describe("calendar profile recorded with a server's health", () => {
  const server = { ...ROW, revision: 2 };
  const probe = async (state: FakeServer, profile: CalendarToolProfile) => {
    stubServer(state);
    const { prisma, updateMany } = fakePrisma(server);
    await connector(prisma, { calendarProfiles: [profile] }).probe(server as never, OWNER);
    return updateMany.mock.lastCall?.[0] as { data: Record<string, unknown> };
  };
  const listsEvents = fakeProfile((tools) => tools.some((tool) => tool.name === "list_events"));

  it("stamps the profile with the revision it was matched for", async () => {
    const state = newServer();
    state.tools = [{ name: "list_events", inputSchema: { type: "object" } }];
    expect((await probe(state, listsEvents)).data).toMatchObject({
      calendarProfile: "fake-profile",
      calendarProfileRevision: 2,
    });
  });

  it("stamps null when no profile fits", async () => {
    expect((await probe(newServer(), listsEvents)).data).toMatchObject({
      calendarProfile: null,
      calendarProfileRevision: 2,
    });
  });

  it("leaves the stored answer alone when the check fails", async () => {
    const state = newServer();
    state.initialize = () => new Response("", { status: 503 });
    const { data } = await probe(state, listsEvents);
    expect(data).toMatchObject({ healthStatus: "error" });
    expect(data).not.toHaveProperty("calendarProfile");
    expect(data).not.toHaveProperty("calendarProfileRevision");
  });

  it("leaves the stored answer alone when a profile cannot be matched", async () => {
    const broken = fakeProfile(() => {
      throw new Error("bad schema");
    });
    const { data } = await probe(newServer(), broken);
    expect(data).toMatchObject({ healthStatus: "ok" });
    expect(data).not.toHaveProperty("calendarProfile");
  });

  it("stamps it when a bot run lists the server's tools", async () => {
    stubServer(newServer());
    const { prisma, updateMany } = fakePrisma(server, { assigned: true });
    await connector(prisma, { calendarProfiles: [fakeProfile(() => true)] }).discoverTools({
      ...OWNER,
      operationId: "run-1",
      traceId: "run-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    });
    await vi.waitFor(() =>
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: expect.arrayContaining([{ id: ROW.id, revision: 2 }]) },
          data: expect.objectContaining({
            calendarProfile: "fake-profile",
            calendarProfileRevision: 2,
          }),
        }),
      ),
    );
  });
});
