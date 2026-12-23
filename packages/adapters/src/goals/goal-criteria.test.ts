import { describe, expect, it } from "vitest";
import { cutCriteria } from "./goal-criteria.js";

const evidence = [{ kind: "check" as const }];
const texts = (condition: string, ...starts: string[]) =>
  cutCriteria(
    condition,
    starts.map((words) => ({ starts: words, met: true, evidence })),
  ).map((criterion) => criterion.text);

describe("cutting a goal into its criteria", () => {
  it("cuts a list before its marks", () => {
    expect(texts("Ship it:\n- tests pass\n- lint is clean", "tests", "lint")).toEqual([
      "Ship it:\n- tests pass\n",
      "- lint is clean",
    ]);
    expect(texts("1. tests pass\n2. lint is clean", "1.", "tests", "lint")).toEqual([
      "1. tests pass\n",
      "2. lint is clean",
    ]);
  });

  it("adds no words the goal does not have, and leaves none out", () => {
    const condition = "tests pass and lint is clean";
    expect(texts(condition, "all tests", "docs are written", "and lint")).toEqual([
      "tests pass ",
      "and lint is clean",
    ]);
    const long = Array.from({ length: 14 }, (_, index) => `part ${index + 10}; `);
    const cut = texts(long.join(""), ...long);
    expect(cut).toHaveLength(10);
    expect(cut.join("")).toBe(long.join(""));
  });

  it("holds a piece to every answer that falls on it", () => {
    const [only] = cutCriteria("tests pass", [
      { starts: "tests", met: true, evidence },
      { starts: "docs are written", met: false, evidence: [] },
    ]);
    expect(only).toMatchObject({ text: "tests pass", met: false });
  });
});
