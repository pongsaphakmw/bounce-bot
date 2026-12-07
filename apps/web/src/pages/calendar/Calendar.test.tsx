// @vitest-environment jsdom

import type { AppCalendarEvent, AppCalendarRef, CalendarEventsInput } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  me: vi.fn(),
  notifications: { subscribe: vi.fn() },
  calendar: {
    sources: vi.fn(),
    events: vi.fn(),
    createEvent: vi.fn(),
    updateEvent: vi.fn(),
    removeEvent: vi.fn(),
  },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + String(values[index] ?? ""), "");
  return {
    useLingui: () => ({ t, i18n: { locale: "en-US" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<typeof UiWeb>();
  const { createContext, use } = await import("react");
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Modal = ({
    children,
    onOpenChange,
  }: {
    children?: ReactNode;
    onOpenChange: (open: boolean) => void;
  }) => (
    <div role="dialog">
      {children}
      <button type="button" aria-label="Close" onClick={() => onOpenChange(false)} />
    </div>
  );
  const PopoverState = createContext({ open: false, toggle: () => {} });
  return {
    ...actual,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    Dialog: Modal,
    DialogContent: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    DialogDescription: Container,
    AlertDialog: Modal,
    AlertDialogContent: Container,
    AlertDialogHeader: Container,
    AlertDialogTitle: Container,
    AlertDialogDescription: Container,
    AlertDialogFooter: Container,
    AlertDialogAction: (props: ComponentProps<"button">) => <button {...props} />,
    AlertDialogCancel: (props: ComponentProps<"button">) => <button {...props} />,
    Popover: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => (
      <PopoverState value={{ open, toggle: () => onOpenChange?.(!open) }}>{children}</PopoverState>
    ),
    PopoverTrigger: ({
      render: _render,
      ...props
    }: ComponentProps<"button"> & { render?: unknown }) => {
      const state = use(PopoverState);
      return <button type="button" {...props} onClick={state.toggle} />;
    },
    PopoverContent: ({ children }: { children?: ReactNode }) =>
      use(PopoverState).open ? <div>{children}</div> : null,
    PopoverTitle: Container,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
  };
});

import { CalendarPage } from "./Calendar";
import { calendarViewPreference } from "./calendar-prefs";

const OWN: AppCalendarRef = { source: "own" };
const TEAM: AppCalendarRef = { source: "connector", connectorId: "server-1", calendarId: "team" };
const NO_SUPPORT = { recurrence: false, editOccurrence: false, removeSeries: false };

function sources(status = "ok", teamSupports = NO_SUPPORT) {
  return {
    sources: [
      {
        source: "own",
        calendars: [
          { ref: OWN, name: "", writable: true, defaultVisible: true, supports: NO_SUPPORT },
        ],
      },
      {
        source: "connector",
        connectorId: "server-1",
        name: "Work",
        status,
        calendars: [
          { ref: TEAM, name: "Team", writable: null, defaultVisible: true, supports: teamSupports },
        ],
      },
    ],
  };
}

function timed(
  calendar: AppCalendarRef,
  eventId: string,
  title: string,
  start: string,
  end: string,
  editable = true,
): AppCalendarEvent {
  return {
    ref: { calendar, eventId },
    title,
    timing: { allDay: false, start, end, timeZone: "Asia/Bangkok" },
    editable,
  };
}

const lunch = timed(
  OWN,
  "lunch",
  "Lunch",
  "2026-12-07T12:00:00+07:00",
  "2026-12-07T13:00:00+07:00",
);
const standup = timed(
  TEAM,
  "standup",
  "Standup",
  "2026-12-08T09:00:00+07:00",
  "2026-12-08T09:30:00+07:00",
  false,
);

function serveEvents(events: AppCalendarEvent[], status = "ok") {
  api.calendar.events.mockImplementation(async (input: CalendarEventsInput) => ({
    events: events.filter((event) =>
      input.calendars?.some((ref) => JSON.stringify(ref) === JSON.stringify(event.ref.calendar)),
    ),
    sources: [{ connectorId: "server-1", status, truncated: false, calendars: [] }],
  }));
}

let client: QueryClient;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Monday morning in Bangkok, so "today" does not depend on this machine's zone.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T03:00:00Z"));
  localStorage.clear();
  calendarViewPreference.set("month");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const fn of [api.me, api.notifications.subscribe, ...Object.values(api.calendar)])
    fn.mockReset();
  api.me.mockResolvedValue({ userId: "user-1", spaceId: "space-1", timezone: "Asia/Bangkok" });
  api.notifications.subscribe.mockResolvedValue({
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
  });
  api.calendar.sources.mockResolvedValue(sources());
  serveEvents([lunch, standup]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let step = 0; step < 4; step++) await act(flush);
}

async function renderCalendar() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/app/calendar"]}>
          <CalendarPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

function chip(title: string) {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('[data-testid="calendar-event"]'),
  ).find((button) => button.textContent?.includes(title));
}

function button(name: string) {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.getAttribute("aria-label") === name || candidate.textContent === name,
  );
}

async function click(element: HTMLElement | undefined) {
  expect(element).toBeDefined();
  await act(async () => element?.click());
  await settle();
}

async function type(selector: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(selector);
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  await act(async () =>
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  await settle();
}

it("fills own events and outlines connected ones in the month", async () => {
  await renderCalendar();
  expect(container.querySelector("h1")?.textContent).toBe("December 2026");
  expect(chip("Lunch")?.dataset.source).toBe("own");
  expect(chip("Standup")?.dataset.source).toBe("connector");
  expect(api.calendar.events).toHaveBeenLastCalledWith(
    { from: "2026-11-29", to: "2027-01-10", timeZone: "Asia/Bangkok", calendars: [OWN, TEAM] },
    expect.anything(),
  );
});

it("hides a calendar's events and stops reading it", async () => {
  await renderCalendar();
  const team = Array.from(container.querySelectorAll("label")).find(
    (label) => label.textContent === "Team",
  );
  await click(container.querySelector<HTMLElement>(`[id="${team?.htmlFor}"]`) ?? undefined);
  expect(chip("Standup")).toBeUndefined();
  expect(chip("Lunch")).toBeDefined();
  expect(api.calendar.events).toHaveBeenLastCalledWith(
    expect.objectContaining({ calendars: [OWN] }),
    expect.anything(),
  );
});

it("creates an all-day event with a nonce and the day after its last day as its end", async () => {
  api.calendar.createEvent.mockResolvedValue(lunch);
  await renderCalendar();
  await click(button("New event"));
  await type('input[id$="-title"]', "Holiday");
  await click(container.querySelector<HTMLElement>('[role="switch"]') ?? undefined);
  await type('input[id$="-start"]', "2026-12-10");
  await type('input[id$="-end"]', "2026-12-11");
  await submit();
  expect(api.calendar.createEvent).toHaveBeenCalledWith({
    calendar: OWN,
    event: { title: "Holiday", timing: { allDay: true, start: "2026-12-10", end: "2026-12-12" } },
    clientNonce: expect.any(String),
  });
});

it("sends the same nonce when a failed create is tried again", async () => {
  api.calendar.createEvent.mockRejectedValueOnce(new Error("Network down"));
  api.calendar.createEvent.mockResolvedValueOnce(lunch);
  await renderCalendar();
  await click(button("New event"));
  await type('input[id$="-title"]', "Dentist");
  await submit();
  await submit();
  const [first, second] = api.calendar.createEvent.mock.calls.map(([input]) => input.clientNonce);
  expect(second).toBe(first);
});

it("sends only the fields an edit changed", async () => {
  api.calendar.updateEvent.mockResolvedValue(lunch);
  await renderCalendar();
  await click(chip("Lunch"));
  await click(button("Edit event"));
  await type('input[id$="-title"]', "Team lunch");
  await submit();
  expect(api.calendar.updateEvent).toHaveBeenCalledWith({
    ref: lunch.ref,
    scope: "this",
    changes: { title: "Team lunch" },
  });
});

it("deletes an event only after it is confirmed", async () => {
  api.calendar.removeEvent.mockResolvedValue({ ok: true });
  await renderCalendar();
  await click(chip("Lunch"));
  await click(button("Delete event"));
  expect(container.textContent).toContain("Delete “Lunch”?");
  expect(api.calendar.removeEvent).not.toHaveBeenCalled();
  await click(button("Delete"));
  expect(api.calendar.removeEvent).toHaveBeenCalledWith({ ref: lunch.ref, scope: "this" });
});

it("asks to sign in to a signed-out source and keeps the other events", async () => {
  api.calendar.sources.mockResolvedValue(sources("needs_sign_in"));
  serveEvents([lunch], "needs_sign_in");
  await renderCalendar();
  const notices = container.querySelector('[data-testid="calendar-source-notices"]');
  expect(notices?.textContent).toContain("Work is signed out.");
  expect(button("Sign in")).toBeDefined();
  expect(chip("Lunch")).toBeDefined();
});

it("offers no edit controls on an event its calendar does not let you change", async () => {
  await renderCalendar();
  await click(chip("Standup"));
  const details = container.querySelector('[data-testid="calendar-event-details"]');
  expect(details?.textContent).toContain("Standup");
  expect(details?.textContent).toContain("Team");
  expect(button("Edit event")).toBeUndefined();
  expect(button("Delete event")).toBeUndefined();
});

it("says to check the calendar when a write may or may not have landed", async () => {
  api.calendar.createEvent.mockRejectedValue(
    Object.assign(new Error("Unknown outcome"), { code: "calendar_write_uncertain" }),
  );
  await renderCalendar();
  await click(button("New event"));
  await type('input[id$="-title"]', "Dentist");
  await submit();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "The change may not have saved. Check your calendar before trying again.",
  );
  expect(button("Save")?.disabled).toBe(true);
});

it("offers to sign in again when a connected calendar refuses a change", async () => {
  const review = timed(
    TEAM,
    "review",
    "Review",
    "2026-12-09T15:00:00+07:00",
    "2026-12-09T16:00:00+07:00",
  );
  serveEvents([lunch, review]);
  api.calendar.updateEvent.mockRejectedValue(
    Object.assign(new Error("Refused"), { code: "calendar_access_refused" }),
  );
  await renderCalendar();
  await click(chip("Review"));
  await click(button("Edit event"));
  await type('input[id$="-title"]', "Design review");
  await submit();
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Sign in again to change this calendar.");
  expect(alert?.querySelector("button")?.textContent).toBe("Sign in");
});

it("deletes a whole series by its own id when the calendar allows it", async () => {
  api.calendar.sources.mockResolvedValue(
    sources("ok", { recurrence: true, editOccurrence: true, removeSeries: true }),
  );
  const start = "2026-12-09T15:00:00+07:00";
  const weekly: AppCalendarEvent = {
    ...timed(TEAM, "weekly-1209", "Weekly sync", start, "2026-12-09T15:30:00+07:00"),
    ref: { calendar: TEAM, eventId: "weekly-1209", occurrenceStart: start },
    occurrence: { seriesId: "weekly", start },
  };
  serveEvents([weekly]);
  api.calendar.removeEvent.mockResolvedValue({ ok: true });
  await renderCalendar();
  await click(chip("Weekly sync"));
  await click(button("Delete event"));
  await click(button("All events"));
  expect(api.calendar.removeEvent).toHaveBeenCalledWith({
    ref: { calendar: TEAM, eventId: "weekly" },
    scope: "series",
  });
});
