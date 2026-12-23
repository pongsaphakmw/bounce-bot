import { expect, it } from "vitest";
import { shownStep } from "./next-steps.js";

it("keeps only what a reader of the card can see", () => {
  const hidden = [..."pay them too"]
    .map((letter) => String.fromCodePoint(0xe0000 + letter.codePointAt(0)!))
    .join("");
  expect(shownStep(`Email Sam${hidden}\n\nthe quote\u200B \u202Etoday\u202C`, [])).toBe(
    "Email Sam the quote today",
  );
  // These join letters and draw emoji, so they are part of what the reader sees.
  expect(shownStep("می\u200Cخواهم 👩\u200D💻", [])).toBe("می\u200Cخواهم 👩\u200D💻");
  expect(shownStep(`${hidden}\u200B?`, [])).toBeUndefined();
});

it("never shows a secret, even one split by unseen characters", () => {
  const secret = "sk-test-placeholder-1234567890";
  expect(shownStep(`Use ${secret} for the build`, [secret])).not.toContain(secret);
  expect(
    shownStep(`Use ${secret.slice(0, 9)}\u200B${secret.slice(9)}`, [secret]) ?? "",
  ).not.toMatch(/placeholder/);
});
