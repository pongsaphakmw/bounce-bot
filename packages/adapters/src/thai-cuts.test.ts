import { describe, expect, it } from "vitest";
import { truncate } from "./approvals/approval-ask.js";
import { capped } from "./notifications/expo-push.js";
import { clampUserProgressMessage } from "./runs/lifecycle/user-progress.js";

// Each limit falls between ท and the vowel above it.
const before = "ก".repeat(9);
const text = `${before}ที่นี่`;

describe("Thai text cut for a person to read", () => {
  it("keeps a push notification, a card and a progress message whole", () => {
    expect(capped(text, 11)).toBe(`${before}…`);
    expect(truncate(text, 10)).toBe(`${before}…`);
    expect(clampUserProgressMessage(text, 11)).toBe(`${before}…`);
  });
});
