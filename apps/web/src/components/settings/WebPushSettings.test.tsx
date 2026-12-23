// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider } from "../../lib/query/query";
import { createQueryRoot } from "../../lib/query/query-root.test-support";
import { WebPushSettings } from "./WebPushSettings";

let root: ReturnType<typeof createQueryRoot>;
let container: HTMLDivElement;

function render() {
  act(() =>
    root.render(
      <I18nProvider i18n={i18n}>
        <QueryUserProvider value="user-1">
          <WebPushSettings />
        </QueryUserProvider>
      </I18nProvider>,
    ),
  );
}

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("PROD", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createQueryRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(navigator, "standalone");
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("offers no switch in an iPhone tab, where it could not work", () => {
  Object.defineProperty(navigator, "standalone", { configurable: true, value: false });
  render();
  expect(container.textContent).toContain("Home Screen");
  expect(container.querySelector('[role="switch"]')).toBeNull();
});

it("cannot be switched while the browser blocks notifications, and shows nothing where there are none", () => {
  render();
  expect(container.textContent).toBe("");
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission: "denied" });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} });
  render();
  const control = container.querySelector('[role="switch"]');
  expect(control?.getAttribute("aria-checked")).toBe("false");
  expect(control?.hasAttribute("data-disabled")).toBe(true);
});
