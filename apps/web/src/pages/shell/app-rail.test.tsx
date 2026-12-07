// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppRailLayout } from "./app-rail";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

type Labs = { board: boolean; calendar: boolean };
const allLabs: Labs = { board: true, calendar: true };

async function render(path: string, labs: Labs) {
  await act(async () =>
    root.render(
      <MemoryRouter key={path} initialEntries={[path]}>
        <Routes>
          <Route element={<AppRailLayout {...labs} />}>
            <Route path="/app" element={<p>chats</p>} />
            <Route path="/app/board" element={<p>board</p>} />
            <Route path="/app/calendar" element={<p>calendar</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  );
}

function current() {
  return host
    .querySelector('[data-testid="app-rail"] [aria-current="page"]')
    ?.getAttribute("aria-label");
}

function links() {
  return [...host.querySelectorAll('[data-testid="app-rail"] a')].map((link) =>
    link.getAttribute("aria-label"),
  );
}

it("marks the section on screen", async () => {
  await render("/app", allLabs);
  expect(host.textContent).toContain("chats");
  expect(current()).toBe("Chats");
  await render("/app/board", allLabs);
  expect(host.textContent).toContain("board");
  expect(current()).toBe("Board");
  await render("/app/board/", allLabs);
  expect(current()).toBe("Board");
  await render("/app/calendar", allLabs);
  expect(host.textContent).toContain("calendar");
  expect(current()).toBe("Calendar");
});

it("lists only the pages whose lab is on", async () => {
  await render("/app", allLabs);
  expect(links()).toEqual(["Chats", "Board", "Calendar"]);
  await render("/app", { board: true, calendar: false });
  expect(links()).toEqual(["Chats", "Board"]);
  await render("/app/calendar", { board: false, calendar: true });
  expect(links()).toEqual(["Chats", "Calendar"]);
  expect(current()).toBe("Calendar");
});

it("leaves the page alone when every lab is off", async () => {
  await render("/app", { board: false, calendar: false });
  expect(host.textContent).toContain("chats");
  expect(host.querySelector('[data-testid="app-rail"]')).toBeNull();
});
