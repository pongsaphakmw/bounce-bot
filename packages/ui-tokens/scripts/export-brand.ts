import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { darkTokens } from "../src/index.ts";

const root = new URL("../../../", import.meta.url);
const path = (name: string) => fileURLToPath(new URL(name, root));
const source = path("packages/ui-tokens/assets/Rakazo.icon/Assets/orange-bot.png");

const portrait = await sharp(source).resize(1024, 1024).png().toBuffer();
async function framed(background: string) {
  return sharp({ create: { width: 1024, height: 1024, channels: 4, background } })
    .composite([{ input: portrait, top: 0, left: 0 }])
    .png()
    .toBuffer();
}
const mask = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" rx="224" fill="white"/></svg>',
);
async function roundedCorners(input: Buffer, size = 1024, rx = 224) {
  const cornerMask =
    size === 1024 && rx === 224
      ? mask
      : Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${rx}" fill="white"/></svg>`,
        );
  return sharp(input)
    .resize(size, size)
    .composite([{ input: cornerMask, blend: "dest-in" }])
    .png()
    .toBuffer();
}
const square = await framed(darkTokens.background);
const rounded = await roundedCorners(square);

async function png(input: Buffer, name: string, size: number) {
  await sharp(input).resize(size, size).png().toFile(path(name));
}

// PNG frames in ICO are supported by modern Windows and browser favicon loaders.
async function ico(input: Buffer, name: string, sizes: number[]) {
  const frames = await Promise.all(sizes.map((size) => sharp(input).resize(size).png().toBuffer()));
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach((frame, index) => {
    const entry = 6 + index * 16;
    const size = sizes[index] ?? 0;
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(frame.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
  });
  await writeFile(path(name), Buffer.concat([header, ...frames]));
}

for (const app of ["web", "www"]) {
  const publicDir = `apps/${app}/public`;
  await png(rounded, `${publicDir}/favicon-16x16.png`, 16);
  await png(rounded, `${publicDir}/favicon-32x32.png`, 32);
  await png(rounded, `${publicDir}/favicon.png`, 128);
  await png(square, `${publicDir}/apple-touch-icon.png`, 180);
  await png(square, `${publicDir}/icon-192.png`, 192);
  await png(square, `${publicDir}/icon-512.png`, 512);
  await ico(rounded, `${publicDir}/favicon.ico`, [16, 32, 48]);
}
await mkdir(path("apps/www/public/brand/kit"), { recursive: true });
await png(rounded, "apps/www/public/brand/rakazo-mark.png", 256);
// The site header shows the mark at 36px; 72px covers 2x screens.
await sharp(rounded)
  .resize(72, 72)
  .webp({ quality: 90 })
  .toFile(path("apps/www/public/brand/rakazo-mark-72.webp"));

// Marketing brand kit exports.
await png(rounded, "apps/www/public/brand/kit/rakazo-icon.png", 1024);
await sharp(rounded)
  .resize(512, 512)
  .webp({ quality: 90 })
  .toFile(path("apps/www/public/brand/kit/rakazo-icon-preview.webp"));
await png(portrait, "apps/www/public/brand/kit/rakazo-mascot.png", 1024);
await sharp(portrait)
  .resize(512, 512)
  .webp({ quality: 90 })
  .toFile(path("apps/www/public/brand/kit/rakazo-mascot-preview.webp"));

// Desktop icons (macOS pre-Tahoe export includes Dock margins).
await png(square, "apps/desktop/assets/icon.png", 1024);
await ico(rounded, "apps/desktop/assets/icon.ico", [16, 32, 48, 64, 128, 256]);
const macInner = await roundedCorners(square, 824, 185);
await sharp({ create: { width: 1024, height: 1024, channels: 4, background: "transparent" } })
  .composite([{ input: macInner, top: 100, left: 100 }])
  .png()
  .toFile(path("apps/desktop/assets/icon-macos.png"));

// Mobile & widget icons.
await png(rounded, "apps/mobile/assets/favicon.png", 128);
await png(square, "apps/mobile/assets/icon.png", 1024);
await png(square, "apps/mobile/assets/app-mark.png", 192);
await png(square, "apps/mobile/ios-widgets/Assets.xcassets/AppMark.imageset/app-mark.png", 192);
await sharp({
  create: { width: 1024, height: 1024, channels: 4, background: darkTokens.background },
})
  .png()
  .toFile(path("apps/mobile/assets/icon-background.png"));

const adaptiveForeground = await sharp(portrait).resize(760, 760).png().toBuffer();
await sharp({ create: { width: 1024, height: 1024, channels: 4, background: "transparent" } })
  .composite([{ input: adaptiveForeground, top: 132, left: 132 }])
  .png()
  .toFile(path("apps/mobile/assets/adaptive-icon.png"));

// The splash shows the character alone, with no plate, so it sits on either splash colour.
await sharp(portrait)
  .resize(640, 640)
  .extend({ top: 192, bottom: 192, left: 192, right: 192, background: "transparent" })
  .png()
  .toFile(path("apps/mobile/assets/splash-icon.png"));

// Monochrome Android themed launcher silhouette (white with transparent cutout eyes).
const monochromeSvg = Buffer.from(`
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 512 512" fill="none">
  <defs>
    <mask id="mono-eyes">
      <rect width="512" height="512" fill="white" />
      <rect x="203" y="250" width="26" height="58" rx="13" fill="black" />
      <rect x="283" y="250" width="26" height="58" rx="13" fill="black" />
    </mask>
  </defs>
  <g fill="white" mask="url(#mono-eyes)">
    <circle cx="256" cy="118" r="32" />
    <path d="M 204 170 C 228 186 284 186 308 170 C 362 178 384 226 384 298 C 384 388 354 426 256 426 C 158 426 128 388 128 298 C 128 226 150 178 204 170 Z" />
  </g>
</svg>`);
await sharp(monochromeSvg)
  .resize(1024, 1024)
  .png()
  .toFile(path("apps/mobile/assets/monochrome-icon.png"));

// Android notification icons must be white alpha silhouettes, with transparent eyes.
const silhouette = await sharp(path("apps/mobile/assets/monochrome-icon.png"))
  .resize(72, 72)
  .extractChannel("alpha")
  .toBuffer();
await sharp({ create: { width: 72, height: 72, channels: 3, background: "white" } })
  .joinChannel(silhouette)
  .png()
  .toFile(path("apps/mobile/assets/notification-icon.png"));
