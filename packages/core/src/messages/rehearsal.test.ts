import type { RehearsalList } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { rehearsalBlock, withHeldStep } from "./rehearsal.js";

it("lists a step once however often the run tries it, and counts what does not fit", () => {
  let list: RehearsalList | undefined;
  for (let index = 0; index < 60; index += 1) {
    list = withHeldStep(list, { title: `Step ${index}` });
    list = withHeldStep(list, { title: "Step 0" });
  }
  expect(list?.held).toHaveLength(50);
  expect(list?.more).toBe(10);
  expect(
    withHeldStep({ held: [{ title: "Shell", detail: "ls" }] }, { title: "Shell" }).held,
  ).toEqual([{ title: "Shell", detail: "ls" }, { title: "Shell" }]);
});

it("says the same in text, one line a step, for an app without the card", () => {
  const block = rehearsalBlock({ held: [{ title: "Send\n- an email" }], more: 2 });
  expect(block).toEqual({
    kind: "text",
    text: "Rehearsal. These steps were not carried out:\n- Send - an email\n- 2 more",
    rehearsal: { held: [{ title: "Send\n- an email" }], more: 2 },
  });
  expect(rehearsalBlock({ held: [] })).toMatchObject({
    text: "Rehearsal. Nothing would have changed.",
    rehearsal: { held: [] },
  });
});
