import { expect, it } from "vitest";
import { goalActions } from "./goal-actions";

it("lets the goal's owner stop, resume and clear it, and anyone else only stop it", () => {
  expect(goalActions({ status: "active", mine: true })).toEqual(["stop", "clear"]);
  expect(goalActions({ status: "paused", mine: true })).toEqual(["resume", "clear"]);
  expect(goalActions({ status: "active", mine: false })).toEqual(["stop"]);
  expect(goalActions({ status: "paused", mine: false })).toEqual([]);
});
