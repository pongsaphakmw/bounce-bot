import { expect, test } from "@playwright/test";
import { BOUNCE_CHARACTERS } from "@rakazo/contracts";
import { bounceCss, bounceFrame, bounceSvgContent } from "@rakazo/core/illustrated-avatar";

const PHASE_MS = 1_234;

for (const character of BOUNCE_CHARACTERS)
  test(`${character} CSS matches the shared native sampler`, async ({ page }) => {
    await page.setContent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200"><style>${bounceCss(character, PHASE_MS)}</style>${bounceSvgContent(character, "#FFAF38")}</svg>`,
    );
    const times = [0, 31, 235, 777, 1_111, 1_731, 2_900, 4_013, 5_157, 7_117, 11_589, 26_999];
    // Every place a blink closes: the lids move for a quarter of a second at a time.
    const blinks = [0.94, 0.955, 0.97].map((at) => at * 5_400 - PHASE_MS);
    for (const time of [...times, ...blinks]) {
      const css = await page.evaluate((at) => {
        for (const animation of document.getAnimations()) {
          animation.pause();
          animation.currentTime = at;
        }
        const page = document.querySelector("svg")!.getScreenCTM()!.inverse();
        const read = (selector: string) => {
          const element = document.querySelector<SVGGraphicsElement>(selector)!;
          const { a, b, c, d, e, f } = page.multiply(element.getScreenCTM()!);
          return { matrix: [a, b, c, d, e, f], opacity: Number(getComputedStyle(element).opacity) };
        };
        return { ball: read(".ball"), body: read(".body"), look: read(".look"), eye: read("rect") };
      }, time);
      const frame = bounceFrame(character, time + PHASE_MS);
      const [a, b, c, d, e, f] = frame.body;
      const [, , , , x, y] = frame.look;
      const look = [a, b, c, d, a * x + c * y + e, b * x + d * y + f];
      const expected = [...frame.ball, frame.ballOpacity, ...frame.body, ...look, d * frame.lid];
      const drawn = [
        ...css.ball.matrix,
        css.ball.opacity,
        ...css.body.matrix,
        ...css.look.matrix,
        css.eye.matrix[3]!,
      ];
      for (const [index, value] of expected.entries())
        expect(drawn[index], `${time} ms, value ${index}`).toBeCloseTo(value, 2);
    }
  });
