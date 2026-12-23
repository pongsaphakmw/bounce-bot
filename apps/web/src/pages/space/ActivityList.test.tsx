// @vitest-environment jsdom

import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const runs = vi.hoisted(() => ({ list: vi.fn() }));
const routines = vi.hoisted(() => ({ accountWarnings: vi.fn(async () => ({ warnings: [] })) }));
vi.mock("../../lib/query/rpc", () => ({
  rpc: { runs, routines },
  rpcForSpace: () => ({ runs, routines }),
  createSpaceRpc: () => ({ runs, routines }),
  selectedSpaceId: () => null,
}));
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    BotAvatar: ({ identity }: { identity: string }) => <i data-avatar={identity} />,
    Button: (props: ComponentProps<"button">) => <button type="button" {...props} />,
    Collapsible: ({ open, children }: { open?: boolean; children?: ReactNode }) => (
      <div data-open={open === undefined ? undefined : String(open)}>{children}</div>
    ),
    CollapsibleContent: Container,
    CollapsibleTrigger: ({ children }: { children?: ReactNode }) => (
      <button type="button">{children}</button>
    ),
    GroupAvatar: () => <i data-avatar="group" />,
    Input: () => null,
    Label: Container,
    OptionSelect: () => null,
    SectionHeading: ({ children }: { children: ReactNode }) => <h3>{children}</h3>,
    Spinner: (props: ComponentProps<"svg">) => <svg role="status" {...props} />,
  };
});

import type { ActivityStatusFilter } from "../../lib/activity-list-filters";
import { emptyActivityFilters } from "../../lib/activity-list-filters";
import { ActivityList } from "./ActivityList";

const listProps = {
  bots: [],
  groups: [],
  toggledSections: new Set<string>(),
  onToggleSection: () => undefined,
  onOpenRun: () => undefined,
  onOpenBot: () => undefined,
  onOpenGroup: () => undefined,
  filters: emptyActivityFilters(),
  onFiltersChange: () => undefined,
  filtersExpanded: false,
  filtersId: "filters",
};

const run = {
  runId: "run-1",
  botId: "bot-1",
  botName: "Scout",
  status: "completed",
  updatedAt: new Date().toISOString(),
};

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
beforeAll(() => {
  notifyManager.setNotifyFunction((notify) => act(notify));
});
afterAll(() => {
  notifyManager.setNotifyFunction((notify) => notify());
  vi.unstubAllGlobals();
});

it("reopens with cached runs and refreshes them in the background", async () => {
  runs.list.mockImplementation(async ({ filter }: { filter: string }) => ({
    runs: filter === "recent" ? [run] : [],
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.append(container);
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <ActivityList {...listProps} />
        </QueryClientProvider>,
      );
    });
    return root;
  };
  try {
    const first = await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Scout"));
    await act(async () => first.unmount());
    await client.invalidateQueries();
    runs.list.mockClear();

    const second = await mount();
    expect(container.querySelector('[aria-label="Loading activity…"]')).toBeNull();
    expect(container.textContent).toContain("Scout");
    await vi.waitFor(() => expect(runs.list).toHaveBeenCalledTimes(2));
    await act(async () => second.unmount());
  } finally {
    container.remove();
  }
});

it("groups attention, work and unread chats under folding headers", async () => {
  runs.list.mockImplementation(async ({ filter }: { filter: string }) => ({
    runs:
      filter === "active"
        ? [
            {
              ...run,
              runId: "ask",
              botId: "marketing",
              botName: "Marketing",
              status: "waiting_input",
              outcome: { kind: "needs_input" },
            },
            { ...run, runId: "work", botId: "research", botName: "Research", status: "running" },
          ]
        : [],
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const openBot = vi.fn();
  const writer = {
    id: "writer",
    name: "Writer",
    status: "completed",
    unread: true,
    preview: "Draft ready",
    color: "orange",
    updatedAt: new Date().toISOString(),
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ActivityList
            {...listProps}
            bots={[writer as never]}
            toggledSections={new Set(["activity:unread"])}
            onOpenBot={openBot}
          />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Marketing"));
    const section = (name: string) => container.querySelector(`section[aria-label="${name}"]`)!;
    expect(section("Needs attention").textContent).toContain("Marketing");
    expect(section("Working").textContent).toContain("Research");
    expect(section("Unread").textContent).toContain("Writer");
    expect(container.querySelector('section[aria-label="Recent"]')).toBeNull();
    expect(section("Needs attention").querySelector("[data-open]")!.getAttribute("data-open")).toBe(
      "true",
    );
    expect(section("Working").querySelector("[data-open]")!.getAttribute("data-open")).toBe(
      "false",
    );
    expect(section("Unread").querySelector("[data-open]")!.getAttribute("data-open")).toBe("true");
    expect(container.textContent).not.toContain("Needs input");
    await act(async () => section("Unread").querySelectorAll("button")[1]!.click());
    expect(openBot).toHaveBeenCalledWith(expect.objectContaining({ id: "writer" }));
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

it("says there are no runs yet when nothing has happened", async () => {
  runs.list.mockImplementation(async () => ({ runs: [] }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ActivityList {...listProps} />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("No runs yet"));
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

it("shows the latest matching run for a chat when the status changes", async () => {
  const latest = { ...run, promptSnippet: "Newer success" };
  const failure = { ...run, runId: "older", status: "failed", promptSnippet: "Older failure" };
  runs.list.mockImplementation(async ({ filter, status }) => {
    if (filter === "recent" && status === undefined) return { runs: [latest] };
    if (filter === "recent" && status === "failed") return { runs: [failure] };
    return { runs: [] };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = (status: ActivityStatusFilter) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ActivityList {...listProps} filters={{ ...listProps.filters, status }} />
        </QueryClientProvider>,
      ),
    );
  const recent = () => container.querySelector('section[aria-label="Recent"]');
  try {
    await show("all");
    await vi.waitFor(() => expect(recent()?.textContent).toContain("Newer success"));
    await show("failed");
    await vi.waitFor(() => expect(recent()?.textContent).toContain("Older failure"));
    expect(recent()?.textContent).not.toContain("Newer success");
    await show("cancelled");
    await vi.waitFor(() => expect(container.textContent).toContain("No runs match these filters."));
    expect(recent()).toBeNull();
    await show("all");
    await vi.waitFor(() => expect(recent()?.textContent).toContain("Newer success"));
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

it("says how a run ended on its row, and says nothing for an outcome it does not know", async () => {
  const finished = (botId: string, outcome?: { kind: string; count?: number }) => ({
    ...run,
    runId: botId,
    botId,
    botName: botId,
    outcome,
  });
  runs.list.mockImplementation(async ({ filter }: { filter: string }) => ({
    runs:
      filter === "recent"
        ? [
            finished("Skipper", { kind: "skipped", count: 2 }),
            finished("Waiter", { kind: "needs_input" }),
            finished("Newer", { kind: "from_a_newer_server" }),
          ]
        : [],
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const unread = { id: "Skipper", name: "Skipper", unread: true, preview: "", color: "orange" };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ActivityList {...listProps} bots={[unread as never]} />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Waiter"));
    const section = (name: string) => container.querySelector(`section[aria-label="${name}"]`)!;
    expect(section("Needs attention").textContent).toContain("Skipped 2 steps");
    expect(section("Recent").querySelector('[aria-label="Waiter, Needs input"]')).not.toBeNull();
    expect(section("Recent").querySelector('[aria-label="Newer, Done"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});

function Search() {
  return <output>{useLocation().search}</output>;
}

it.each([
  [undefined, "?mcp"],
  ["composio", "?integrations"],
])(
  "counts a dropped account under Needs attention and offers its sign-in (%s)",
  async (connectorId, search) => {
    runs.list.mockImplementation(async () => ({ runs: [] }));
    const warning = {
      kind: "app",
      accountId: "server-1",
      name: "Tracker",
      canRepair: true,
      routineIds: ["a", "b"],
      ...(connectorId ? { connectorId } : {}),
    };
    routines.accountWarnings.mockResolvedValueOnce({ warnings: [warning] } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/app/bot-1"]}>
          <QueryClientProvider client={client}>
            <ActivityList {...listProps} />
            <Search />
          </QueryClientProvider>
        </MemoryRouter>,
      );
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Tracker"));
    expect(container.querySelectorAll('[data-testid="account-warning"]')).toHaveLength(1);
    expect(container.textContent).toContain("2 routines waiting");
    expect(container.textContent).not.toContain("No runs yet");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="account-warning"] button')!.click();
    });
    expect(container.querySelector("output")?.textContent).toBe(search);
    await act(async () => root.unmount());
  },
);
