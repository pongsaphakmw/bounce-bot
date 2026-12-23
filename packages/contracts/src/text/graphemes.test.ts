import { describe, expect, it } from "vitest";
import { sliceGraphemes } from "./graphemes.js";

describe("sliceGraphemes", () => {
  it.each([
    ["a vowel above and a tone mark", "ที่นี่", 2, ""],
    ["the next cluster", "ที่นี่", 5, "ที่"],
    ["a vowel below", "ผู้ใหญ่", 2, ""],
    ["sara am, which follows its consonant", "น้ำ", 2, ""],
    ["a vowel written before its consonant", "ปั๊มแก๊ส", 5, "ปั๊ม"],
    ["a flag", "ok🇹🇭", 4, "ok"],
    ["a joined emoji", "a👩‍💻", 3, "a"],
    ["a skin tone", "👍🏽", 2, ""],
  ])("does not cut through %s", (_name, text, end, expected) => {
    expect(sliceGraphemes(text, end)).toBe(expected);
  });

  it("keeps text that fits, whatever it ends with", () => {
    expect(sliceGraphemes("เ", 1)).toBe("เ");
    expect(sliceGraphemes("กี๊", 10)).toBe("กี๊");
  });
});
