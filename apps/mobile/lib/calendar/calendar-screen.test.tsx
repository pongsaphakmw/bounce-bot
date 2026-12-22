// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import type {
  AppCalendarEvent,
  AppCalendarSource,
  CalendarEventsInput,
  CalendarEventsOutput,
} from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { EffectCallback, ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import CalendarScreen from "../../app/my-calendar";
import { queryClient } from "../query/query";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  push: vi.fn(),
  signals: new Map<string, () => unknown>(),
}));
const { rpc } = state;
vi.mock("../api/api", () => ({
  rpc: state.rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (kind: string, onChange: () => unknown, enabled: boolean) => {
    if (enabled) state.signals.set(kind, onChange);
    else state.signals.delete(kind);
  },
}));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../settings/back-to-settings", () => ({ useBackToSettings: () => undefined }));
vi.mock("../navigation/screen-header", () => ({ useScreenHeader: () => undefined }));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: EffectCallback) => useEffect(effect, [effect]),
  useIsFocused: () => true,
  useRouter: () => ({ push: state.push }),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    ActivityIndicator: () => createElement("div", { role: "progressbar" }),
    RefreshControl: () => null,
    ScrollView: View,
    StyleSheet: { create: <T,>(styles: T) => styles },
    Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
    View,
  };
});
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: <T,>(factory: () => T) => factory(),
}));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../i18n/i18n", () => ({ useDateLocale: () => "en-US" }));
vi.mock("../routines/routine", () => ({ deviceTimeZone: () => "UTC" }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    busy,
  }: {
    label: string;
    onPress: () => void;
    busy?: boolean;
  }) =>
    createElement(
      "button",
      { type: "button", "aria-label": label, onClick: onPress, disabled: busy },
      label,
    ),
}));
vi.mock("../../components/settings/settings-group", () => ({
  useStackedSettings: () => false,
  SettingsGroup: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement("section", { "aria-label": label }, children),
  SettingsRow: ({
    title,
    detail,
    onPress,
  }: {
    title: string;
    detail?: string;
    onPress?: () => void;
  }) =>
    createElement(
      onPress ? "button" : "div",
      { "data-row": "", onClick: onPress },
      createElement("b", null, title),
      createElement("small", null, detail),
    ),
}));

i18n.activate("en");

// 19:00 on Dec 6 in Los Angeles, already Dec 7 in UTC.
const NOW = "2026-12-07T03:00:00Z";
const ZONE = "America/Los_Angeles";
const own = { source: "own" } as const;
const work = { source: "connector", connectorId: "server-1", calendarId: "work" } as const;

function timed(
  id: string,
  title: string,
  start: string,
  end: string,
  calendar: AppCalendarEvent["ref"]["calendar"] = own,
): AppCalendarEvent {
  return {
    ref: { calendar, eventId: id },
    title,
    timing: { allDay: false, start, end, timeZone: "UTC" },
    editable: false,
  };
}
function allDay(id: string, title: string, start: string, end: string): AppCalendarEvent {
  return {
    ref: { calendar: own, eventId: id },
    title,
    timing: { allDay: true, start, end },
    editable: false,
  };
}
const dinner = {
  ...timed("dinner", "Dinner", "2026-12-07T03:30:00Z", "2026-12-07T04:30:00Z"),
  location: "Home",
};
const holiday = allDay("holiday", "Holiday", "2026-12-06", "2026-12-07");
const conference = timed(
  "conference",
  "Conference",
  "2026-12-07T17:00:00Z",
  "2026-12-10T01:00:00Z",
  work,
);
const connectorSource = (
  status: "ok" | "needs_sign_in" | "not_working",
  connectorId = "server-1",
  name = "Work calendar",
): AppCalendarSource => ({ source: "connector", connectorId, name, status, calendars: [] });

const server = {
  sources: [] as AppCalendarSource[],
  events: (_input: CalendarEventsInput): CalendarEventsOutput => ({ events: [], sources: [] }),
};
const callsTo = (proc: string) => rpc.mock.calls.filter(([name]) => name === proc);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  state.signals.clear();
  state.push.mockReset();
  server.sources = [];
  server.events = () => ({ events: [], sources: [] });
  rpc.mockReset();
  rpc.mockImplementation(async (proc: string, input: CalendarEventsInput) => {
    if (proc === "me") return { timezone: ZONE };
    if (proc === "calendar/sources") return { sources: server.sources };
    if (proc === "calendar/events") return server.events(input);
    throw new Error(`unexpected ${proc}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

// Times use a narrow no-break space before AM and PM; lines stay apart.
const clean = (text: string | null | undefined) => (text ?? "").replace(/[^\S\n]/g, " ");
const button = (label: string) =>
  [...host.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? clean(element.textContent)) === label,
  );
const rowsOf = (section: Element) =>
  [...section.querySelectorAll("[data-row]")].map((row) => ({
    title: clean(row.querySelector("b")?.textContent),
    detail: clean(row.querySelector("small")?.textContent),
  }));
/** The day groups, each with its header and rows. */
const days = () =>
  [...host.querySelectorAll("section[aria-label]")].map((section) => ({
    day: section.getAttribute("aria-label"),
    rows: rowsOf(section),
  }));
/** The rows above the days, for calendars that cannot be read. */
const notices = () =>
  [...host.querySelectorAll("section:not([aria-label])")].flatMap((section) => rowsOf(section));

async function open() {
  await act(async () => root.render(createElement(CalendarScreen)));
  await vi.waitFor(() => expect(host.querySelector('[role="progressbar"]')).toBeNull());
}

it("lists each day's events in the display zone, all-day ones first", async () => {
  server.events = () => ({ events: [dinner, holiday], sources: [] });
  await open();
  expect(days()).toEqual([
    {
      day: "Today, Dec 6",
      rows: [
        { title: "Holiday", detail: "All day" },
        { title: "Dinner", detail: "7:30 PM – 8:30 PM\nHome" },
      ],
    },
  ]);
  expect(callsTo("calendar/events")[0]?.[1]).toEqual({
    from: "2026-12-06",
    to: "2027-01-06",
    timeZone: ZONE,
  });
});

it("shows a multi-day event under each of its days", async () => {
  server.events = () => ({ events: [conference], sources: [] });
  await open();
  expect(
    days().map(({ day, rows }) => [day, rows.map((row) => row.detail.split("\n")[0])]),
  ).toEqual([
    ["Tomorrow, Dec 7", ["From 9:00 AM"]],
    ["Tuesday, Dec 8", ["All day"]],
    ["Wednesday, Dec 9", ["Until 5:00 PM"]],
  ]);
});

it("names the connected calendar an event comes from, and only then", async () => {
  server.sources = [connectorSource("ok")];
  server.events = () => ({ events: [dinner, { ...conference, title: "Review" }], sources: [] });
  await open();
  const rows = days().flatMap((day) => day.rows);
  expect(rows.find((row) => row.title === "Review")?.detail).toBe("From 9:00 AM\nWork calendar");
  expect(rows.find((row) => row.title === "Dinner")?.detail).not.toContain("Work calendar");
});

it("shows a calendar that needs sign-in above the days and opens its settings", async () => {
  server.sources = [connectorSource("needs_sign_in"), connectorSource("ok", "server-2", "Team")];
  server.events = () => ({ events: [dinner], sources: [] });
  await open();
  expect(notices()).toEqual([{ title: "Work calendar", detail: "Needs sign-in" }]);
  expect(days()[0]?.rows.map((row) => row.title)).toEqual(["Dinner"]);
  await act(async () => host.querySelector<HTMLElement>("button[data-row]")?.click());
  expect(state.push).toHaveBeenCalledWith({ pathname: "/mcp-server", params: { id: "server-1" } });
});

it("shows a calendar the events read found not working, without a way to open it", async () => {
  server.sources = [connectorSource("ok")];
  server.events = () => ({
    events: [dinner],
    sources: [{ connectorId: "server-1", status: "not_working", truncated: false, calendars: [] }],
  });
  await open();
  expect(notices()).toEqual([{ title: "Work calendar", detail: "Not working" }]);
  expect(host.querySelector("button[data-row]")).toBeNull();
});

it("says so when nothing is coming up, and still offers more days", async () => {
  await open();
  expect(days()).toEqual([]);
  expect(host.textContent).toContain("No upcoming events.");
  expect(button("Load more")).toBeDefined();
});

it("notes that a calendar returned only part of its events", async () => {
  server.events = () => ({
    events: [dinner],
    sources: [{ connectorId: "server-1", status: "ok", truncated: true, calendars: [] }],
  });
  await open();
  expect(host.textContent).toContain("Some events are not shown.");
});

it("reads again on a Calendar change", async () => {
  server.events = () => ({ events: [dinner], sources: [] });
  await open();
  expect(days()[0]?.rows.map((row) => row.title)).toEqual(["Dinner"]);
  const reads = callsTo("calendar/events").length;
  const sourceReads = callsTo("calendar/sources").length;

  server.events = () => ({ events: [dinner, holiday], sources: [] });
  await act(async () => state.signals.get("calendar")?.());
  await vi.waitFor(() =>
    expect(days()[0]?.rows.map((row) => row.title)).toEqual(["Holiday", "Dinner"]),
  );
  expect(callsTo("calendar/events")).toHaveLength(reads + 1);
  expect(callsTo("calendar/sources")).toHaveLength(sourceReads + 1);
});

it("reads the next window of days on Load more and keeps an event once", async () => {
  const later = allDay("later", "Later", "2027-01-06", "2027-01-07");
  server.events = (input) =>
    input.from === "2026-12-06"
      ? { events: [dinner, holiday], sources: [] }
      : { events: [holiday, later], sources: [] };
  await open();
  const next = deferred<CalendarEventsOutput>();
  rpc.mockImplementationOnce(async () => next.promise);
  await act(async () => button("Load more")?.click());
  await vi.waitFor(() => expect(button("Load more")?.disabled).toBe(true));
  expect(callsTo("calendar/events").at(-1)?.[1]).toEqual({
    from: "2027-01-06",
    to: "2027-02-06",
    timeZone: ZONE,
  });

  await act(async () => next.resolve({ events: [holiday, later], sources: [] }));
  await vi.waitFor(() => expect(days()).toHaveLength(2));
  expect(days()).toEqual([
    {
      day: "Today, Dec 6",
      rows: [
        { title: "Holiday", detail: "All day" },
        { title: "Dinner", detail: "7:30 PM – 8:30 PM\nHome" },
      ],
    },
    { day: "Wednesday, Jan 6, 2027", rows: [{ title: "Later", detail: "All day" }] },
  ]);
  expect(button("Load more")?.disabled).toBe(false);
});

it("offers Retry after a failed first load", async () => {
  rpc.mockImplementation(async (proc: string) => {
    if (proc === "me") return { timezone: ZONE };
    if (proc === "calendar/sources") return { sources: [] };
    if (callsTo("calendar/events").length === 1) throw new Error("Offline");
    return { events: [dinner], sources: [] };
  });
  await act(async () => root.render(createElement(CalendarScreen)));
  await vi.waitFor(() => expect(button("Retry")).toBeDefined());
  expect(host.textContent).toContain("Offline");
  await act(async () => button("Retry")?.click());
  await vi.waitFor(() => expect(days()[0]?.rows.map((row) => row.title)).toEqual(["Dinner"]));
  expect(button("Retry")).toBeUndefined();
});
