import { BOUNCE_CHARACTERS } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { bounceFrame, bounceLoopMs, bouncePhaseMs } from "./bounce-motion.js";

const numbers = (frame: ReturnType<typeof bounceFrame>) => Object.values(frame).flat();
const still = [1, 0, 0, 1, 0, 0];

it.each(BOUNCE_CHARACTERS)(
  "repeats %s exactly in its loop, so a restarted clock never jumps",
  (c) => {
    const loop = bounceLoopMs(c);
    for (const time of [0, 1, 777, 2345, 5150, loop - 1]) {
      const later = numbers(bounceFrame(c, time + loop));
      for (const [index, value] of numbers(bounceFrame(c, time)).entries())
        expect(later[index]).toBeCloseTo(value, 5);
    }
  },
);

it.each(BOUNCE_CHARACTERS)("rests %s on its still drawing at any moment", (c) => {
  for (const time of [0, 1600, 3000])
    expect(numbers(bounceFrame(c, time, 0)).map((value) => value + 0)).toEqual([
      ...still,
      1,
      ...still,
      ...still,
      1,
    ]);
});

it("starts resting from the near side when the ball is past half its lap", () => {
  const { ball } = bounceFrame("loop", 3600, 0.01);
  // Backwards through the whole lap would lean the other way.
  expect(ball[1]).toBeLessThan(0);
});

it("spreads bots over the loop even when their ids are nearly the same", () => {
  const phases = Array.from({ length: 8 }, (_, index) => bouncePhaseMs(`bot-${index}`)).sort(
    (a, b) => a - b,
  );
  for (const [index, phase] of phases.entries())
    if (index > 0) expect(phase - phases[index - 1]!).toBeGreaterThan(100);
});
