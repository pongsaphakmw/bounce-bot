// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextStepsCard } from "./NextStepsCard";

let container: HTMLDivElement;
let root: Root;
const onStart = vi.fn();

beforeEach(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onStart.mockReset().mockResolvedValue({ ok: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <NextStepsCard
          steps={[
            { text: "Email Sam" },
            { text: "Book 12 (?) seats" },
            { text: "Done", started: true },
          ]}
          onStart={onStart}
        />
      </QueryClientProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const row = (index: number) => container.querySelectorAll("li")[index]!;
const button = (index: number, name: string) =>
  [...row(index).querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  )!;
const sent = () => onStart.mock.calls.map(([step]) => step);

it("sends one step once, with the text it shows", async () => {
  await act(async () => {
    button(0, "Start").click();
    button(0, "Start").click();
  });
  await act(async () => button(0, "Start").click());

  expect(sent()).toEqual([{ index: 0, text: "Email Sam" }]);
  expect(button(1, "Start").disabled).toBe(false);
  expect(row(2).querySelector("button")).toBeNull();
});

it("sends the edited text, and drops an edit that is cancelled", async () => {
  const edit = (value: string) => {
    act(() => button(1, "Edit").click());
    const input = row(1).querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        value,
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  edit("Something else");
  act(() => button(1, "Cancel").click());
  expect(row(1).querySelector("p")!.textContent).toBe("Book 12 (?) seats");

  edit("  ");
  expect(button(1, "Start").disabled).toBe(true);
  act(() => button(1, "Cancel").click());

  edit("Book 10 seats");
  await act(async () => button(1, "Start").click());
  expect(sent()).toEqual([{ index: 1, text: "Book 10 seats" }]);
});
