# App icon source

`Rakazo.icon` is the shared editable source for macOS and iOS. Open it in Apple's
Icon Composer with Xcode 26 or newer. The Signal Emerald Kinetic Bouncy Bot foreground
keeps its neo-geometric studio lighting, sits centered (`[0, 0]`), and uses the system
dark background (`#141414`).

macOS packaging compiles the source into a Tahoe asset catalog and generates the
legacy ICNS fallback. Expo copies the same source into the iOS project.

The platform exports are:

- `apps/desktop/assets/icon-macos.png`: 1024-pixel macOS pre-Tahoe export, including
  Dock margins (`824x824` squircle centered on a transparent canvas).
- `apps/mobile/assets/icon.png`: opaque 1024-pixel square for the generic/legacy icon,
  with no rounded mask or Dock margins.
- `apps/mobile/assets/adaptive-icon.png`: transparent 1024-pixel Android foreground;
  the Kinetic Bouncy Bot is scaled to `760x760` and centered inside the launcher safe zone.
- `apps/mobile/assets/icon-background.png`: opaque Android background using the
  shared dark background token (`#141414`).
- `apps/mobile/assets/monochrome-icon.png`: matching Android alpha silhouette with
  transparent cutout eyes for themed launchers.

Refresh platform exports after changing the source. Android supplies its own mask;
never bake Mac corners, a rim, or an outer shadow into adaptive layers.

Run `pnpm --filter @rakazo/ui-tokens export:brand` to refresh the web and marketing
favicons, install icons, marketing mark, brand kit previews, Windows/Linux icons,
mobile splash, and mobile web favicon. These use the same Signal Emerald Kinetic Bouncy
Bot foreground with the shared dark background, a rounded mask for small browser marks,
and transparent splash padding. The notification export uses the monochrome silhouette
so its eyes remain transparent.

After exporting, run `pnpm exec tsx apps/www/src/marketing/scripts/render-og.mjs` to refresh the
marketing page social cards; set `CHROME_PATH` to a headless Chrome executable when
it is not available at the script's default location.

## Alternate app icons

`app-icons/` holds the 512-pixel opaque squares people can pick as the app's icon in settings,
named by their id in `APP_ICONS` (`packages/contracts/src/clients/app-icons.ts`). The default is
the primary icon above. Run `pnpm --filter @rakazo/ui-tokens export:app-icons` after adding or
changing one: it writes the desktop Dock and taskbar files, the 180-pixel mobile images the iOS
build resizes into its alternate icon sets, and the web picker thumbnails.

## Animated vector avatars

The animated Bounce Bot avatar uses SVG paths and gradients in the shared
`logo-avatar-art.ts` definition, mirroring the same Kinetic Bouncy Bot superellipse
capsule-dome, hovering orb, and recessed pill eyes across Web, React Native, and push
notifications. No raster body is embedded or loaded by the vector renderer.
