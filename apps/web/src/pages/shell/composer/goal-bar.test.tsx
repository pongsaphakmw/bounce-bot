// @vitest-environment jsdom
import type { ThreadGoal } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../../lib/query/query-root.test-support";
import { GoalBar } from "./goal-bar";

vi.mock("../../../components/IconTooltip", () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));
const goals = vi.hoisted(() => ({ resume: vi.fn(), clear: vi.fn() }));
vi.mock("../../../lib/query/rpc", () => {
  const rpc = { goals, threads: { get: vi.fn() } };
  return {
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
    selectedSpaceId: () => null,
    SPACE_SELECTED_EVENT: "space-selected",
  };
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onStop = vi.fn(async () => {});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  goals.resume.mockReset().mockResolvedValue({ ok: true });
  goals.clear.mockReset().mockResolvedValue({ ok: true });
  onStop.mockClear();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const goal = (extra: Partial<ThreadGoal> = {}): ThreadGoal => ({
  id: "goal-1",
  condition: "All tests pass",
  verifyCommand: null,
  status: "active",
  pauseReason: null,
  turns: 3,
  maxTurns: 50,
  mine: true,
  ...extra,
});
const render = (value: ThreadGoal) =>
  act(() =>
    root.render(<GoalBar goal={value} botId="bot-1" stopDisabled={false} onStop={onStop} />),
  );
const button = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);

it("shows the turn and offers Stop and Clear while active", async () => {
  await render(goal());
  expect(host.textContent).toContain("All tests pass");
  expect(host.textContent).toContain("Turn 3 of 50");
  expect(button("Resume goal")).toBeNull();
  await act(async () => button("Stop goal")?.click());
  expect(onStop).toHaveBeenCalledOnce();
  await act(async () => button("Clear goal")?.click());
  expect(goals.clear).toHaveBeenCalledWith({ botId: "bot-1" });
});

it("gives the reason and offers Resume while paused", async () => {
  await render(goal({ status: "paused", pauseReason: "turn_limit" }));
  expect(host.textContent).toContain("Goal paused: turn limit");
  expect(button("Stop goal")).toBeNull();
  await act(async () => button("Resume goal")?.click());
  expect(goals.resume).toHaveBeenCalledWith({ botId: "bot-1" });
});

it("resumes a goal that reached its limit only with a higher one", async () => {
  await render(goal({ status: "paused", pauseReason: "spend_limit", limitCents: 500 }));
  expect(host.textContent).toContain("Goal paused: spending limit");
  await act(async () => button("Resume goal")?.click());
  expect(goals.resume).not.toHaveBeenCalled();

  const field = host.querySelector<HTMLInputElement>('input[aria-label="New limit, above $5"]')!;
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await type("5");
  expect(button("Resume goal")?.disabled).toBe(true);
  await type("7.50");
  await act(async () => button("Resume goal")?.click());
  expect(goals.resume).toHaveBeenCalledExactlyOnceWith({ botId: "bot-1", limitCents: 750 });
});

it("leaves the new limit unasked, and the goal set, when the field is cancelled", async () => {
  await render(goal({ status: "paused", pauseReason: "spend_limit", limitCents: 500 }));
  await act(async () => button("Resume goal")?.click());
  expect(button("Clear goal")).toBeNull();
  await act(async () => button("Cancel")?.click());
  expect(host.querySelector("input")).toBeNull();
  expect(button("Clear goal")).not.toBeNull();
  expect(goals.clear).not.toHaveBeenCalled();
});

it("leaves Resume and Clear to the person who set the goal", async () => {
  await render(goal({ status: "paused", pauseReason: "stopped", mine: false }));
  expect(button("Resume goal")).toBeNull();
  expect(button("Clear goal")).toBeNull();
});

it("shows why a change failed", async () => {
  goals.clear.mockRejectedValue(new Error("Only the person who set this goal can change it."));
  await render(goal());
  await act(async () => button("Clear goal")?.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "Only the person who set this goal can change it.",
  );
});
