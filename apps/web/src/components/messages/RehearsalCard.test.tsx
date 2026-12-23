// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type { RehearsalList } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RehearsalCard } from "./RehearsalCard";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const show = (rehearsal: RehearsalList) =>
  act(() => root.render(<RehearsalCard rehearsal={rehearsal} />));

it("says what each step would have done, with its details a press away", () => {
  show({
    held: [
      {
        title: "Gmail send email",
        detail: "Subject: Friday",
        outcome: { action: { kind: "send_email", to: ["Ana"], count: 1 } },
      },
      { title: "Place order" },
    ],
    more: 3,
  });
  const rows = [...container.querySelectorAll("li")];
  expect(rows.map((row) => row.querySelector("span")?.textContent ?? row.textContent)).toEqual([
    "Send an email to \u2068Ana\u2069",
    "Place order",
    "3 more",
  ]);
  const detail = container.querySelector("p[dir]")!;
  expect(detail.textContent).toBe("Subject: Friday");
  expect(detail.closest("[hidden]")).not.toBeNull();
  act(() => container.querySelector("button")!.click());
  expect(detail.closest("[hidden]")).toBeNull();
});

it("says that nothing would have changed when no step was held back", () => {
  show({ held: [] });
  expect(container.textContent).toBe("RehearsalNothing would have changed.");
});
