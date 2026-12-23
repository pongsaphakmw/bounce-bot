import type { ReactNode } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    accessibilityLabel,
  }: {
    children: ReactNode;
    accessibilityLabel: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../lib/native/native", () => ({ useThemedStyles: () => ({}) }));
vi.mock("../../lib/inbox/activity", () => ({ formatActivityRelativeTime: () => "" }));
vi.mock("./inbox-styles", () => ({ createInboxStyles: () => ({}) }));
vi.mock("../bots/bot-avatar", () => ({ BotAvatar: () => <i /> }));
const accounts = vi.hoisted(() => ({ warnings: [] as unknown[] }));
vi.mock("../../lib/routines/account-warnings", () => ({
  openAccountSignIn: () => undefined,
  useRoutineAccountWarnings: () => accounts.warnings,
}));
vi.mock("../integrations/connector-icon", () => ({ ConnectorIcon: () => <i /> }));
vi.mock("../bots/group-avatar", () => ({ GroupAvatar: () => <i /> }));
vi.mock("./inbox-rows", () => ({
  FALLBACK_COLOR: "orange",
  SectionToggle: ({ title, collapsed }: { title: string; collapsed: boolean }) => (
    <button type="button" aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`} />
  ),
  ConversationRow: ({
    title,
    unread,
    actions,
    accessibilityLabel,
    preview,
  }: {
    preview?: string;
    title: string;
    unread: boolean;
    actions?: string[];
    accessibilityLabel: string;
  }) => (
    <button
      type="button"
      data-unread={unread || undefined}
      data-actions={actions?.join(" ")}
      aria-label={accessibilityLabel}
      data-preview={preview || undefined}
    >
      {title}
    </button>
  ),
  ChatSwipe: ({ rowKey, children }: { rowKey: string; children: ReactNode }) => (
    <section data-swipe={rowKey}>{children}</section>
  ),
}));

import { ActivitySection } from "./inbox-activity";

it("opens Needs attention and Unread by default and folds Working until the user opens it", () => {
  const markup = renderToStaticMarkup(
    createElement(ActivitySection, {
      activity: {
        active: [
          {
            runId: "ask",
            botId: "marketing",
            botName: "Marketing",
            status: "waiting_input",
            browserEgressRoute: "desktop",
            outcome: { kind: "needs_input" },
          },
          { runId: "work", botId: "research", botName: "Research", status: "running" },
        ] as never,
        recent: [],
      },
      status: "loaded",
      bots: [
        { id: "marketing", name: "Marketing", status: "waiting_input" },
        { id: "research", name: "Research", status: "running" },
        { id: "writer", name: "Writer", status: "idle", unread: true },
      ] as never,
      groups: [{ id: "studio", name: "Studio", unread: true }] as never,
      toggledSections: new Set<string>(),
      onToggleSection: () => undefined,
      openChat: () => undefined,
    }),
  );
  expect(markup).toContain('aria-label="Collapse Needs attention"');
  expect(markup).toContain('aria-label="Expand Working"');
  expect(markup).toContain('aria-label="Collapse Unread"');
  expect(markup).toContain('aria-label="Marketing, Needs input, Browsing through paired computer"');
  // Its section already says that it waits.
  expect(markup).toContain('data-preview="Browsing through paired computer"');
  expect(markup).not.toContain("Research");
  expect(markup).toContain('data-unread="true" aria-label="Studio, unread"');
});

it("tracks the chat’s unread state as a bot moves to Recent and a group keeps working", () => {
  const render = (botUnread: boolean, groupUnread: boolean) =>
    renderToStaticMarkup(
      <ActivitySection
        activity={{
          active: [
            {
              runId: "work",
              botId: "writer",
              botName: "Writer",
              groupId: "team",
              groupName: "Team",
              status: "running",
            },
          ] as never,
          recent: [
            { runId: "done", botId: "writer", botName: "Writer", status: "completed" },
          ] as never,
        }}
        status="loaded"
        bots={[{ id: "writer", name: "Writer", unread: botUnread }] as never}
        groups={[{ id: "team", name: "Team", unread: groupUnread }] as never}
        toggledSections={new Set(["activity:working"])}
        onToggleSection={() => undefined}
        openChat={() => undefined}
      />,
    );

  const direct = render(true, false);
  expect(direct).toContain('data-unread="true" aria-label="Writer, unread"');
  expect(direct.match(/data-unread/g)).toHaveLength(1);
  const group = render(false, true);
  expect(group).toContain('aria-label="Writer, Done"');
  expect(group).toContain('data-unread="true" aria-label="Writer, Team, unread,');
  expect(render(false, false)).not.toContain("unread");
});

it("offers the inbox swipe actions on activity rows and leaves out archived chats", () => {
  const markup = renderToStaticMarkup(
    createElement(ActivitySection, {
      activity: {
        active: [],
        recent: [
          { runId: "a", botId: "marketing", botName: "Marketing", status: "completed" },
          { runId: "b", botId: "archived", botName: "Archived", status: "completed" },
        ] as never,
      },
      status: "loaded",
      bots: [{ id: "marketing", name: "Marketing", status: "idle" }] as never,
      groups: [],
      toggledSections: new Set<string>(),
      onToggleSection: () => undefined,
      openChat: () => undefined,
      swipe: {
        botAction: () => undefined,
        groupAction: () => undefined,
        sections: [],
        onOrganize: () => undefined,
        onEditSection: () => undefined,
      },
    }),
  );
  expect(markup).toContain(
    '<section data-swipe="activity:bot:marketing"><button type="button" data-actions="unread archive pin" aria-label="Marketing, Done" data-preview="Done">Marketing</button></section>',
  );
  expect(markup).not.toContain("Archived");
});

it.each([
  ["loading", ""],
  ["loaded", "No runs yet"],
  ["failed", "Could not load activity"],
] as const)("says why nothing is listed once the inbox is gone (%s)", (status, text) => {
  const markup = renderToStaticMarkup(
    createElement(ActivitySection, {
      activity: { active: [], recent: [] },
      status,
      bots: [],
      groups: [],
      toggledSections: new Set<string>(),
      onToggleSection: () => undefined,
      openChat: () => undefined,
    }),
  );
  expect(markup.replace(/<[^>]+>/g, "")).toBe(text);
});

it("says how a run ended, on compact and recent rows alike", () => {
  const markup = renderToStaticMarkup(
    <ActivitySection
      activity={{
        active: [],
        recent: [
          {
            runId: "skip",
            botId: "writer",
            botName: "Writer",
            status: "completed",
            promptSnippet: "Check the sample",
            outcome: { kind: "skipped", count: 1 },
          },
          {
            runId: "wait",
            botId: "scout",
            botName: "Scout",
            status: "completed",
            outcome: { kind: "needs_input" },
          },
          {
            runId: "newer",
            botId: "editor",
            botName: "Editor",
            status: "completed",
            outcome: { kind: "from_a_newer_server" },
          },
        ] as never,
      }}
      status="loaded"
      bots={
        [
          { id: "writer", name: "Writer", unread: true },
          { id: "scout", name: "Scout" },
          { id: "editor", name: "Editor" },
        ] as never
      }
      groups={[]}
      toggledSections={new Set<string>()}
      onToggleSection={() => undefined}
      openChat={() => undefined}
    />,
  );
  expect(markup).toContain('aria-label="Collapse Needs attention"');
  expect(markup).toContain('data-preview="Skipped 1 step: Check the sample"');
  expect(markup).toContain('aria-label="Scout, Needs input"');
  expect(markup).toContain('aria-label="Editor, Done"');
});

it("lists a dropped account once under Needs attention with how many routines wait", () => {
  accounts.warnings = [
    {
      kind: "app",
      accountId: "server-1",
      name: "Tracker",
      canRepair: true,
      routineIds: ["a", "b"],
    },
  ];
  const markup = renderToStaticMarkup(
    <ActivitySection
      activity={{ active: [], recent: [] }}
      status="loaded"
      bots={[]}
      groups={[]}
      toggledSections={new Set<string>()}
      onToggleSection={() => undefined}
      openChat={() => undefined}
    />,
  );
  accounts.warnings = [];
  expect(markup).toContain('aria-label="Collapse Needs attention"');
  expect(markup).toContain('aria-label="Tracker, Sign in again for 2 routines"');
  expect(markup).not.toContain("No runs yet");
});
