// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type {
  GoalActivity,
  GoalActivityCursor,
  GoalActivityEntry,
  GoalProgress,
} from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GoalActivityDialog } from "./goal-activity-dialog";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    goals: {
      activity: {
        infiniteOptions: (options: {
          input: (before: GoalActivityCursor | null) => unknown;
          initialPageParam: GoalActivityCursor | null;
          getNextPageParam: (page: GoalActivity) => GoalActivityCursor | null;
        }) => ({
          queryKey: ["offline-goal-activity"],
          queryFn: ({ pageParam }: { pageParam: GoalActivityCursor | null }) =>
            read(options.input(pageParam)),
          initialPageParam: options.initialPageParam,
          getNextPageParam: options.getNextPageParam,
        }),
      },
    },
  }),
}));
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      size: _size,
      variant: _variant,
      ...props
    }: ComponentProps<"button"> & { size?: string; variant?: string }) => <button {...props} />,
    Dialog: Container,
    DialogContent: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    Disclosure: ({ summary, children }: { summary: ReactNode; children: ReactNode }) => (
      <details>
        <summary>{summary}</summary>
        {children}
      </details>
    ),
  };
});

const goal: GoalProgress = {
  id: "goal-1",
  botId: "bot-2",
  botName: "Researcher",
  condition: "The tests pass",
  state: "stalled",
  pauseReason: null,
  turns: 2,
  maxTurns: 50,
  plan: null,
  lastActivityAt: "2026-12-06T09:00:00.000Z",
};
const page = (entries: GoalActivityEntry[], nextCursor: GoalActivityCursor | null = null) => ({
  goal: { ...goal, verifyCommand: "pnpm test checkout", lastReason: "Two tests still fail." },
  entries,
  nextCursor,
});
const run = (id: string, calls: Extract<GoalActivityEntry, { kind: "run" }>["calls"]) => ({
  kind: "run" as const,
  id,
  at: "2026-12-06T09:00:00.000Z",
  turn: 2,
  status: "failed" as const,
  calls,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
const onOpenChat = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  notifyManager.setScheduler((callback) => callback());
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  i18n.load("en", {});
  i18n.activate("en");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <GoalActivityDialog goal={goal} onClose={vi.fn()} onOpenChat={onOpenChat} />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
}

it("lists each run's calls as the chat showed them, with the command set as code", async () => {
  read.mockResolvedValue(
    page([
      run("run-1", [
        {
          name: "Shell",
          activity: "Running: pnpm test",
          command: "pnpm test",
          outcome: "failed",
          count: 1,
        },
        { name: "Web search", activity: null, command: null, outcome: "succeeded", count: 3 },
      ]),
      {
        kind: "event",
        id: "event-1",
        at: "2026-12-06T08:00:00.000Z",
        change: "set",
        pauseReason: null,
        turns: null,
      },
    ]),
  );
  await render();

  const [shell, search] = [...host.querySelectorAll("li li")];
  expect(shell?.textContent).toContain("Running: pnpm test");
  expect(shell?.querySelector("code")?.textContent).toBe("pnpm test");
  expect(shell?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Failed");
  expect(search?.textContent).toContain("Web search");
  expect(search?.textContent).toContain("×3");
  expect(host.querySelector('[data-testid="goal-activity-run"]')?.textContent).toContain("Turn 2");
  expect(host.textContent).toContain("Goal set");
  expect(host.textContent).toContain("pnpm test checkout");
});

it("lists the goal's criteria, each opening to what met it", async () => {
  const call = {
    name: "Shell",
    activity: "Running: pnpm test",
    command: "pnpm test",
    outcome: "succeeded" as const,
    count: 1,
  };
  const { goal: detail, ...rest } = page([]);
  read.mockResolvedValue({
    ...rest,
    goal: {
      ...detail,
      criteria: [
        { text: "the tests pass,", met: true, evidence: [{ kind: "call", call }] },
        {
          text: "you like the copy",
          met: true,
          evidence: [{ kind: "message", text: "Reads well." }],
        },
        { text: "and lint is clean", met: false, evidence: [] },
      ],
    },
  } satisfies GoalActivity);
  await render();

  const rows = [...host.querySelectorAll('[data-testid="goal-criteria"] > li')];
  expect(rows.map((row) => row.querySelector('[role="img"]')?.getAttribute("aria-label"))).toEqual([
    "Met",
    "Met",
    "Not met",
  ]);
  expect(rows[0]?.querySelector("summary")?.textContent).toContain("the tests pass,");
  expect(rows[0]?.querySelector("details li code")?.textContent).toBe("pnpm test");
  expect(rows[1]?.querySelector("details q")?.textContent).toBe("Reads well.");
  // Nothing to open.
  expect(rows[2]?.querySelector("details")).toBeNull();
});

it("reads older runs from where the last page ended", async () => {
  const cursor = { id: "run-1", createdAt: "2026-12-06T09:00:00.000Z" };
  read.mockResolvedValueOnce(page([run("run-1", [])], cursor));
  read.mockResolvedValueOnce(page([run("run-0", [])]));
  await render();

  const more = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Load more",
  );
  await act(async () => more?.click());
  await act(flush);

  expect(read).toHaveBeenLastCalledWith({ goalId: "goal-1", before: cursor });
  expect(host.querySelectorAll('[data-testid="goal-activity-run"]')).toHaveLength(2);
});

it("opens the goal's chat", async () => {
  read.mockResolvedValue(page([]));
  await render();

  await act(async () => host.querySelector<HTMLElement>('[data-testid="goal-open-chat"]')?.click());

  expect(onOpenChat).toHaveBeenCalledWith("bot-2");
});
