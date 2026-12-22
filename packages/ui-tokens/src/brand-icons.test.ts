import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { expect, it } from "vitest";

const SIZE = 32;
const SOURCE = "packages/ui-tokens/assets/Rakazo.icon/Assets/orange-bot.png";
const file = (name: string) => fileURLToPath(new URL(`../../../${name}`, import.meta.url));

/** The middle of the picture at a small size, over black: past the margins each export differs in. */
async function middle(name: string) {
  const { width } = await sharp(file(name)).metadata();
  const edge = Math.round(width * 0.2);
  const side = width - edge * 2;
  const cropped = await sharp(file(name))
    .flatten({ background: "black" })
    .extract({ left: edge, top: edge, width: side, height: side })
    .toBuffer();
  return sharp(cropped).resize(SIZE, SIZE).removeAlpha().raw().toBuffer();
}

// A merge can replace a picture without a conflict anyone reads. Change the hash only together
// with the picture, then run `pnpm --filter @rakazo/ui-tokens export:brand`.
it("keeps Bounce Bot's own picture as the source of every icon", () => {
  expect(
    createHash("sha256")
      .update(readFileSync(file(SOURCE)))
      .digest("hex"),
  ).toBe("8922aedd9b2d3cfefb941aaa99b7ecc5dd88bdbda19a0f07c4140a7b489cb4ad");
});

it.each([
  "apps/web/public/favicon.png",
  "apps/web/public/apple-touch-icon.png",
  "apps/web/public/icon-192.png",
  "apps/web/public/icon-512.png",
  "apps/mobile/assets/icon.png",
  "apps/mobile/assets/favicon.png",
  "apps/desktop/assets/icon.png",
])("%s shows that picture", async (name) => {
  const brand = await middle(SOURCE);
  const icon = await middle(name);
  const difference =
    brand.reduce((sum, value, index) => sum + Math.abs(value - icon[index]!), 0) / brand.length;
  // The exports differ by less than 10 of 255; another picture by more than 100.
  expect(difference).toBeLessThan(30);
});
