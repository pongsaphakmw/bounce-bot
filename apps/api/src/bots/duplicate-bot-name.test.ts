import { describe, expect, it } from "vitest";
import { duplicateBotName } from "./duplicate-bot-name.js";

describe("duplicateBotName", () => {
  it("shortens a long Thai name between whole characters", () => {
    expect(duplicateBotName(`${"ก".repeat(73)}ที่`)).toBe(`${"ก".repeat(73)} copy`);
  });
});
