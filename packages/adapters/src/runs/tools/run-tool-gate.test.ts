import type { RehearsalList } from "@rakazo/contracts";
import type * as Core from "@rakazo/core";
import type { ActionApprovalRule } from "@rakazo/core";
import { locationSecrets } from "@rakazo/core";
import type * as Db from "@rakazo/db";
import { recordAuditEvent } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult, DENIED_ACTION_ERROR } from "../../approvals/approval-effect.js";
import { recordEffect } from "../lifecycle/run-effects.js";
import { HELD_IN_REHEARSAL } from "../rehearsal/rehearsal.prompt.js";
import { gateToolCall } from "./run-tool-gate.js";
import type { ToolRequest } from "./run-tool-request.js";
import { reviewToolCall } from "./run-tool-review.js";

const plans = vi.hoisted(() => [] as string[]);
const reviewOnly = vi.hoisted(() => [] as (boolean | undefined)[]);
vi.mock("@rakazo/core", async (importOriginal) => {
  const core = await importOriginal<typeof Core>();
  return {
    ...core,
    planActionGate: (input: Parameters<typeof core.planActionGate>[0]) => {
      const plan = core.planActionGate(input);
      plans.push(plan);
      reviewOnly.push(input.reviewOnly);
      return plan;
    },
  };
});
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  recordAuditEvent: vi.fn(async () => {}),
}));
// Recording the effect a person answers is where an ask begins; the test stops there.
vi.mock("../lifecycle/run-effects.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordEffect: vi.fn(async () => {
    throw new Error("asks the user");
  }),
  claimEffect: vi.fn(async () => true),
}));
// Showing a card begins with renewing the run's lease, so an effect that was recorded stops there.
vi.mock("../lifecycle/run-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  renewRunLease: vi.fn(async () => {
    throw new Error("asks the user");
  }),
}));
vi.mock("./run-tool-review.js", () => ({
  reviewToolCall: vi.fn(async () => ({ decision: "ask", reason: "Not what the owner asked for." })),
}));

const loginUse = {
  kind: "login" as const,
  login: "work",
  site: "https://login.example.test",
  title: "login.example.test",
  fields: ["Password"],
  savedAt: "2026-09-01T00:00:01.000Z",
};

function gate(options: {
  trigger?: string;
  neverAsk?: boolean;
  rule?: "always_allow" | "deny";
  asks?: boolean;
  location?: string;
}) {
  const args = { actions: [{ kind: "fill_secret", ref: "e1", secret: "work", field: "Password" }] };
  const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
  const request: ToolRequest = {
    name: "browser_act",
    args,
    executionId,
    connectorCall: { tool: "browser_act", args, executionId, route: undefined },
    effectRequest: options.location ? { url: "https://example.test/?lat=45.5" } : args,
    resolvedTool: undefined,
    catalogRemapped: false,
    nextApprovedTool: undefined,
    approvedEffectKey: undefined,
    replayEffectToolName: "browser_act",
    fleetSummary: undefined,
    heldForApproval: false,
    settingsChange: false,
    ignoresAllowRules: false,
    purchase: undefined,
    cardUse: undefined,
    loginUse: options.asks === false ? undefined : loginUse,
  };
  const ctx = {
    deps: { prisma: {} },
    run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: options.trigger ?? "user" },
    runId: "run-1",
    bot: { id: "bot-1", name: "Helper" },
    thread: { id: "thread-1" },
    context: { signal: new AbortController().signal },
    source: { ownerStartedRun: true },
    tools: { connector: new Map(), connectedPlugins: [] },
    state: {
      locationSecrets: options.location ? locationSecrets(options.location) : undefined,
      tainted: false,
      effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
    },
    trust: {
      loadApprovalRules: async () =>
        options.rule
          ? [{ effect: options.rule, matchKind: "tool", matchValue: "browser_act" }]
          : [],
      loadTaskRules: async () => [],
      loadOwnerRules: async () => [],
      loadAutoReviewPreference: async () => ({
        enabled: false,
        skipApprovals: Boolean(options.neverAsk),
      }),
    },
  };
  return gateToolCall(ctx as never, request, undefined).then(
    (outcome) => outcome,
    (error: Error) => error.message,
  );
}

it("refuses a one-time coordinate before the approval effect can be recorded", async () => {
  expect(await gate({ location: "45.500" })).toEqual({
    result: { error: expect.stringContaining("one-time location") },
  });
});

describe("gateToolCall: a login that asks first", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  it("asks the user every time in Ask and Auto, even over an Always allow rule", async () => {
    for (const options of [{}, { rule: "always_allow" as const }]) {
      plans.length = 0;
      expect(await gate(options)).toBe("asks the user");
      expect(plans).toEqual(["ask"]);
    }
  });

  it("runs it without asking in Never ask", async () => {
    plans.length = 0;
    await gate({ neverAsk: true });
    expect(plans).toEqual(["allow"]);
  });

  it("asks in a webhook run too, where the card expires if nobody answers", async () => {
    plans.length = 0;
    expect(await gate({ trigger: "webhook" })).toBe("asks the user");
    expect(plans).toEqual(["ask"]);
  });

  it("is refused by a rule that blocks the tool", async () => {
    expect(await gate({ rule: "deny" })).toEqual({
      result: { error: expect.stringContaining("is blocked in this space") },
    });
  });
});

describe("gateToolCall: typing into a page after outside content, in Auto", () => {
  const typed = (
    state: { pageUrl?: string; pageUrlUncertain?: boolean },
    actions: Record<string, unknown>[] = [{ kind: "fill", ref: "e2", text: "12 Rua Nova" }],
  ) => {
    const args = { actions };
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const request = {
      name: "browser_act",
      args,
      executionId,
      connectorCall: { tool: "browser_act", args, executionId, route: undefined },
      effectRequest: args,
      replayEffectToolName: "browser_act",
      heldForApproval: false,
      settingsChange: false,
      ignoresAllowRules: false,
    } as unknown as ToolRequest;
    const ctx = {
      deps: { prisma: {}, autoReview: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        ...state,
        tainted: true,
        taintedBeyondOwnComputer: true,
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        searchResultUrls: new Set<string>(),
        loadTrustedSites: async () => new Set(["example.com"]),
        loadApprovalRules: async () => [],
        loadTaskRules: async () => [],
        loadOwnerRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: true, skipApprovals: false }),
      },
    };
    return gateToolCall(ctx as never, request, undefined).catch(() => undefined);
  };

  beforeEach(() => {
    reviewOnly.length = 0;
  });

  it("leaves typing on a site the run was given alone, and judges it once a desktop action may have moved the page", async () => {
    await typed({ pageUrl: "https://shop.example.com/address" });
    await typed({ pageUrl: "https://shop.example.com/address", pageUrlUncertain: true });
    await typed({ pageUrl: "https://forms.example.net/" });
    expect(reviewOnly).toEqual([false, true, true]);
  });

  it("judges typing after a click in the same call, which can leave the page", async () => {
    await typed({ pageUrl: "https://shop.example.com/address" }, [
      { kind: "fill", ref: "e2", text: "12 Rua Nova" },
      { kind: "click", ref: "e3" },
    ]);
    await typed({ pageUrl: "https://shop.example.com/address" }, [
      { kind: "click", ref: "e9" },
      { kind: "fill", ref: "e2", text: "12 Rua Nova" },
    ]);
    expect(reviewOnly).toEqual([false, true]);
  });
});

describe("gateToolCall: Auto Review when only backup approval models are set", () => {
  it("reviews a gated call through the backups rather than running it unreviewed", async () => {
    vi.mocked(recordEffect).mockResolvedValueOnce({
      duplicate: false,
      effect: { id: "effect-1", status: "intended" },
    } as never);
    const backup = { provider: "provider-example", modelId: "model-example" };
    const args = { url: "https://new.example.org/page" };
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const request = {
      name: "web_fetch",
      args,
      executionId,
      connectorCall: { tool: "web_fetch", args, executionId, route: undefined },
      effectRequest: args,
      replayEffectToolName: "web_fetch",
      heldForApproval: false,
      settingsChange: false,
      ignoresAllowRules: false,
    } as unknown as ToolRequest;
    const ctx = {
      deps: { prisma: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        tainted: false,
        approval: {},
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        searchResultUrls: new Set<string>(),
        loadTrustedSites: async () => new Set<string>(),
        loadApprovalRules: async () => [],
        loadTaskRules: async () => [],
        loadOwnerRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: true, skipApprovals: false }),
        // The deployment names no reviewer, so nothing stands in for the member's empty first row.
        loadApprovalModel: async () => ({ primary: null, backups: [backup], primarySource: null }),
      },
    };
    const outcome = await gateToolCall(ctx as never, request, undefined).catch(
      (error: Error) => error.message,
    );
    expect(outcome).toBe("asks the user");
    expect(reviewToolCall).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        checking: expect.objectContaining({
          checker: null,
          reviewSettings: expect.objectContaining({ backups: [backup] }),
        }),
      }),
    );
  });
});

describe("gateToolCall: Auto Review refuses before it asks the owner", () => {
  const args = { prompt: "A lighthouse at dawn" };
  const checkerAsks = {
    decision: "ask",
    reason: "Not what the owner asked for.",
    checkerAsked: true,
  };
  // Refused earlier in the run for other arguments: each tool gets one refusal, whatever it was given.
  const refusedBefore = {
    request: { prompt: "A cat" },
    result: { refused: "review", error: "Refused earlier." },
  };

  beforeEach(() => {
    vi.mocked(reviewToolCall).mockClear();
    vi.mocked(recordAuditEvent).mockClear();
  });

  async function autoGate(options: {
    name?: string;
    args?: Record<string, unknown>;
    effect?: Record<string, unknown>;
    duplicate?: boolean;
    earlier?: unknown[];
    verdict?: Record<string, unknown>;
    /** What "Allow for this task" allowed earlier in the run. */
    taskRules?: ActionApprovalRule[];
  }) {
    const callArgs = options.args ?? args;
    const name = options.name ?? "generate_image";
    vi.mocked(recordEffect).mockResolvedValueOnce({
      duplicate: options.duplicate ?? false,
      effect: { id: "effect-1", status: "intended", ...options.effect },
    } as never);
    if (options.verdict) vi.mocked(reviewToolCall).mockResolvedValueOnce(options.verdict as never);
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const request = {
      name,
      args: callArgs,
      executionId,
      connectorCall: { tool: name, args: callArgs, executionId, route: undefined },
      effectRequest: callArgs,
      replayEffectToolName: name,
      heldForApproval: false,
      settingsChange: false,
      ignoresAllowRules: false,
    } as unknown as ToolRequest;
    const externalEffect = {
      findMany: vi.fn(async () => options.earlier ?? []),
      updateMany: vi.fn(async () => ({ count: 1 })),
    };
    const ctx = {
      deps: { prisma: { externalEffect }, autoReview: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      secrets: [],
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        tainted: false,
        approval: {},
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        searchResultUrls: new Set<string>(),
        loadTrustedSites: async () => new Set<string>(),
        loadApprovalRules: async () => [],
        loadTaskRules: async () => options.taskRules ?? [],
        loadOwnerRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: true, skipApprovals: false }),
      },
    };
    const outcome = await gateToolCall(ctx as never, request, undefined).catch(
      (error: Error) => error.message,
    );
    return { outcome, externalEffect };
  }

  it("refuses the first ask with the checker's reason, stores it, and asks nobody", async () => {
    const { outcome, externalEffect } = await autoGate({ verdict: checkerAsks });
    expect(outcome).toEqual({
      result: { error: expect.stringContaining("Reason: Not what the owner asked for.") },
    });
    expect(externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "intended" },
      data: {
        status: "denied",
        result: { refused: "review", error: expect.stringContaining("Not what the owner asked") },
      },
    });
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "denied",
        metadata: expect.objectContaining({ reason: "review_refused" }),
      }),
    );
  });

  it("asks the owner when the tool was refused by review earlier, and does not call that a denial", async () => {
    const { outcome, externalEffect } = await autoGate({
      verdict: checkerAsks,
      earlier: [refusedBefore],
    });
    expect(outcome).toBe("asks the user");
    expect(externalEffect.updateMany).not.toHaveBeenCalled();
  });

  it("asks the owner when the checker could not run, since that says nothing about the action", async () => {
    const { outcome, externalEffect } = await autoGate({
      verdict: { decision: "ask", reason: "Checker could not complete the review." },
    });
    expect(outcome).toBe("asks the user");
    expect(externalEffect.updateMany).not.toHaveBeenCalled();
  });

  it("asks the owner for an action that always needs approval, without reviewing it", async () => {
    const { outcome } = await autoGate({
      name: "claim_email_address",
      args: { address: "bot@example.test" },
    });
    expect(outcome).toBe("asks the user");
    expect(reviewToolCall).not.toHaveBeenCalled();
  });

  it("runs what the user allowed for this task without reviewing it, as a saved rule does", async () => {
    const taskRules = [
      { effect: "always_allow" as const, matchKind: "tool" as const, matchValue: "generate_image" },
    ];
    const { outcome } = await autoGate({ taskRules });
    expect(outcome).toMatchObject({ call: { bypassApproval: true } });
    expect(reviewToolCall).not.toHaveBeenCalled();
  });

  it("still refuses a repeat of an action the user denied, without reviewing it", async () => {
    const { outcome } = await autoGate({
      earlier: [{ request: args, result: null }],
    });
    expect(outcome).toEqual({ result: { error: DENIED_ACTION_ERROR } });
    expect(reviewToolCall).not.toHaveBeenCalled();
  });

  it("replays a call refused by review as that refusal, not as a card", async () => {
    const stored = { refused: "review", error: "Refused as first stored." };
    const { outcome } = await autoGate({
      duplicate: true,
      effect: { status: "denied", result: stored, reviewDecision: "ask" },
    });
    expect(outcome).toEqual({ result: { error: stored.error }, replayed: true });
    expect(reviewToolCall).not.toHaveBeenCalled();
  });
});

describe("gateToolCall: a rehearsal", () => {
  type Tool = { readOnly?: boolean; readOnlyVetted?: boolean; explicitApproval?: boolean };

  async function rehearse(
    name: string,
    args: Record<string, unknown> = {},
    options: { mode?: "auto" | "never"; connected?: Tool; rules?: ActionApprovalRule[] } = {},
  ) {
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const tool = options.connected && { name, description: "", inputSchema: {} };
    const request = {
      name,
      args,
      executionId,
      connectorCall: { tool: name, args, executionId, route: undefined },
      effectRequest: args,
      replayEffectToolName: name,
      resolvedTool: tool && { ...tool, ...options.connected },
      heldForApproval: false,
      settingsChange: false,
      ignoresAllowRules: false,
    } as unknown as ToolRequest;
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const ctx = {
      deps: {
        prisma: {
          externalEffect: { findMany: async () => [], updateMany },
          attempt: { count: async () => 1 },
        },
        autoReview: {},
      },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "rehearsal" },
      runId: "run-1",
      secrets: ["hunter22"],
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        tainted: false,
        approval: {},
        reply: {} as { heldBack?: RehearsalList },
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        searchResultUrls: new Set<string>(),
        loadTrustedSites: async () => new Set<string>(),
        loadTrustedConnectors: async () => new Set<string>(),
        receivedOutsideMessage: async () => false,
        loadApprovalRules: async () => options.rules ?? [],
        loadTaskRules: async () => [],
        loadOwnerRules: async () => [],
        loadAutoReviewPreference: async () => ({
          enabled: options.mode === "auto",
          skipApprovals: options.mode !== "auto",
        }),
      },
    };
    const outcome = await gateToolCall(ctx as never, request, undefined);
    return { outcome, held: ctx.state.reply.heldBack?.held, updateMany };
  }
  const notDone = { result: { done: false, note: HELD_IN_REHEARSAL } };

  beforeEach(() => {
    vi.mocked(recordEffect).mockResolvedValue({
      duplicate: false,
      effect: { id: "effect-1", status: "intended" },
    } as never);
  });
  // Back to the effect that asks.
  afterEach(() => {
    vi.mocked(recordEffect).mockReset();
  });

  it.each([
    ["a file write", "write_file", { path: "a.txt", content: "A" }],
    ["a shell command", "shell", { command: "ls" }],
    ["a helper", "run_subagent", { name: "scout", task: "Look around" }],
    ["stopping a helper", "stop_subagent", { id: "helper-1" }],
    ["another bot", "message_bot", { bot_id: "bot-2", message: "Hi" }],
    ["a click on a page", "browser_act", { actions: [{ kind: "click", ref: "e1" }] }],
    ["taking the screen", "request_takeover", { reason: "Sign in" }],
    ["a remembered item", "routine_items", { operation: "record", items: ["a"] }],
    ["a rule", "save_rule", { rule: "Ask first" }],
    ["a goal", "goal_set", { condition: "Done" }],
    ["a tool this server does not know", "surprise_tool", {}],
  ])("holds back %s with nothing asked, recorded or left allowed", async (_, name, args) => {
    const rules = [
      { effect: "always_allow" as const, matchKind: "tool" as const, matchValue: name },
    ];
    for (const options of [{}, { rules }]) {
      const { outcome, held } = await rehearse(name, args, options);
      expect(outcome).toEqual(notDone);
      expect(held).toHaveLength(1);
    }
    expect(recordEffect).not.toHaveBeenCalled();
  });

  it.each([
    ["read_file", { path: "a.txt" }],
    ["routine_items", { operation: "check", items: ["a"] }],
    ["save_page", { pageId: "page-1" }],
  ])("runs %s, which reads", async (name, args) => {
    const { outcome, held } = await rehearse(name, args);
    expect(outcome).toHaveProperty("call");
    expect(held).toBeUndefined();
  });

  it("holds back a page's source sent with anything to save", async () => {
    const { outcome } = await rehearse("save_page", { pageId: "page-1", html: "<p>New</p>" });
    expect(outcome).toEqual(notDone);
  });

  it("runs a connected tool only when it declares the read its name says it is", async () => {
    const ran = async (name: string, connected: Tool) =>
      "call" in (await rehearse(name, {}, { connected })).outcome;
    expect(await ran("list_orders", { readOnly: true })).toBe(true);
    expect(await ran("orders", { readOnlyVetted: true })).toBe(true);
    expect(await ran("list_orders", {})).toBe(false);
    expect(await ran("list_orders", { readOnly: false })).toBe(false);
    // The server picks both the name and the claim, so the claim frees no other name.
    expect(await ran("orders", { readOnly: true })).toBe(false);
    expect(await ran("delete_orders", { readOnly: true })).toBe(false);
    expect(await ran("list_orders", { readOnly: true, explicitApproval: true })).toBe(false);
  });

  it("holds back a read the review refuses, instead of asking later", async () => {
    const url = "https://new.example.org/page";
    const { outcome, held, updateMany } = await rehearse("web_fetch", { url }, { mode: "auto" });
    expect(reviewToolCall).toHaveBeenCalled();
    expect(outcome).toEqual(notDone);
    expect(held).toHaveLength(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "effect-1", status: "intended" },
      data: { status: "denied", result: { refused: "rehearsal" } },
    });
  });

  it("hides secrets in the list as an approval card does", async () => {
    const { held } = await rehearse("shell", { command: "login --password hunter22" });
    expect(held).toEqual([{ title: "Shell", detail: expect.stringContaining("login") }]);
    expect(JSON.stringify(held)).not.toContain("hunter22");
  });
});

describe("MCP resume explicit approval", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  it.each([false, true])(
    "requires a person even with an existing allow rule (Auto Review enabled: %s)",
    async (autoEnabled) => {
      const name = "installed__install-1__resume";
      const executionId = JSON.stringify(["pi-tool", "main", "call-resume"]);
      const request: ToolRequest = {
        name: name,
        args: { executionId: "exec-1" },
        executionId,
        connectorCall: {
          tool: name,
          args: { executionId: "exec-1" },
          executionId,
          route: { connectorId: "installed", resourceId: "install-1", toolName: "resume" },
        },
        effectRequest: { executionId: "exec-1" },
        resolvedTool: {
          name,
          description: "Continue a paused action",
          inputSchema: { type: "object" },
          readOnly: true,
          explicitApproval: true,
        },
        catalogRemapped: false,
        nextApprovedTool: undefined,
        approvedEffectKey: undefined,
        replayEffectToolName: name,
        fleetSummary: undefined,
        heldForApproval: false,
        settingsChange: false,
        ignoresAllowRules: false,
        purchase: undefined,
        cardUse: undefined,
        loginUse: undefined,
      };
      const ctx = {
        deps: { prisma: {}, autoReview: autoEnabled ? {} : undefined },
        run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
        runId: "run-1",
        bot: { id: "bot-1", name: "Helper" },
        thread: { id: "thread-1" },
        context: { signal: new AbortController().signal },
        source: { ownerStartedRun: true },
        tools: { connector: new Map(), connectedPlugins: [] },
        state: {
          tainted: false,
          effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
        },
        trust: {
          loadApprovalRules: async () => [
            { effect: "always_allow", matchKind: "tool", matchValue: name },
          ],
          loadAutoReviewPreference: async () => ({
            enabled: autoEnabled,
            skipApprovals: false,
          }),
        },
      };
      await expect(gateToolCall(ctx as never, request, undefined)).rejects.toThrow("asks the user");
      expect(plans).toEqual(["ask"]);
    },
  );
});

it("pauses a scoped batch when action verification is interrupted", async () => {
  const controller = new AbortController();
  const name = "mcp__notes__call";
  const args = { calls: [{ path: "tools.notes.rename" }] };
  const request = {
    name,
    args,
    executionId: "call-1",
    connectorCall: { tool: name, args, executionId: "call-1" },
    resolvedTool: {
      batch: {
        items: "calls",
        action: "path",
        approvalScope: {
          resolve: async () => {
            controller.abort();
            return undefined;
          },
        },
      },
    },
  } as unknown as ToolRequest;
  const approval = { pausePending: false };
  const ctx = { context: { signal: controller.signal }, state: { approval } };
  await expect(gateToolCall(ctx as never, request, undefined)).resolves.toEqual({
    result: approvalPausedToolResult(),
  });
  expect(approval.pausePending).toBe(true);
});
