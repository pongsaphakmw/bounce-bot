import { botEyeColor, lightTokens } from "@rakazo/ui-tokens";
import type { AvatarEyes } from "./avatar-shape.js";
import { contrastRatio } from "./bot-avatar-colors.js";

export const LOGO_AVATAR_VIEWBOX = "0 0 100 100";

/** The body (and the eyes/orb on it) sits this far down its plate. */
export const LOGO_AVATAR_BODY_Y = 2;

/** Hovering kinetic orb above the crown dimple, in the body's coordinates. */
export const LOGO_ORB = { cx: 50, cy: 13.5, r: 6.4 } as const;

/** Concave crown dimple beneath the hovering orb. */
export const LOGO_DIMPLE = { cx: 50, cy: 29.2, rx: 10.5, ry: 2.6 } as const;

/** Vertical pill eyes, in the body's own coordinates. */
export const LOGO_AVATAR_EYES: AvatarEyes = {
  width: 6.8,
  height: 14.5,
  leftCx: 40.5,
  rightCx: 59.5,
  cy: 50.5,
};

/** Dark eyes while they read on the body, otherwise whichever page color contrasts more. */
export function logoAvatarEyeInk(
  bodyColor: string,
  page: { background: string; foreground: string } = lightTokens,
): string {
  if (contrastRatio(bodyColor, botEyeColor) >= 3.5) return botEyeColor;
  return contrastRatio(bodyColor, page.foreground) >= contrastRatio(bodyColor, page.background)
    ? page.foreground
    : page.background;
}

/** Smooth C2-continuous cubic fit to the Kinetic Bouncy Bot capsule-dome; no raster image is embedded. */
export const LOGO_BODY_PATH =
  "M50.0000 24.6667C58.5000 24.6667 67.0000 24.8333 72.0833 29.5833C77.1667 34.3333 78.8333 43.6667 78.6667 53.0833C78.5000 62.5000 76.5000 72.0000 71.4167 77.2500C66.3333 82.5000 58.1667 83.5000 50.0000 83.5000C41.8333 83.5000 33.6667 82.5000 28.5833 77.2500C23.5000 72.0000 21.5000 62.5000 21.3333 53.0833C21.1667 43.6667 22.8333 34.3333 27.9167 29.5833C33.0000 24.8333 41.5000 24.6667 50.0000 24.6667Z";

/** Shared vector paint palette for web SVG and react-native-svg. */
export function logoAvatarPaint(hex: string, originalOrange = false) {
  const full = hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex;
  const raw = originalOrange ? "#ff7b08" : full;
  const rgb = [1, 3, 5].map((i) => Number.parseInt(raw.slice(i, i + 2), 16));
  const shade = (factor: number) =>
    `#${rgb
      .map((v) =>
        Math.max(0, Math.min(255, Math.round(v * factor)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")}`;
  return {
    base: shade(1),
    light: shade(1.12),
    mid: shade(1),
    shadow: shade(0.76),
    edge: shade(0.92),
    deep: shade(0.55),
    flank: originalOrange ? "#c14d08" : shade(0.58),
    contact: originalOrange ? "#961b00" : shade(0.42),
    rim: originalOrange
      ? "#fff1dc"
      : `#${rgb
          .map((v) =>
            Math.round(v + (255 - v) * 0.9)
              .toString(16)
              .padStart(2, "0"),
          )
          .join("")}`,
  };
}

/** Shared, directional surface lighting for web and native SVG bodies. */
export const LOGO_AVATAR_LIGHTING = {
  body: { cx: "62%", cy: "28%", r: "78%" },
  orb: { cx: "64%", cy: "32%", r: "68%" },
  flank: {
    gradientUnits: "userSpaceOnUse",
    cx: 0,
    cy: 0,
    r: 1,
    gradientTransform: "matrix(36 0 0 38 22 68)",
  },
  crown: {
    gradientUnits: "userSpaceOnUse",
    cx: 0,
    cy: 0,
    r: 1,
    gradientTransform: "matrix(26 0 0 24 62 34)",
    peak: 0.3,
    shoulder: 0.14,
  },
  dimple: {
    gradientUnits: "userSpaceOnUse",
    x1: "50",
    y1: "26.5",
    x2: "50",
    y2: "32",
  },
  rimUpper: {
    gradientUnits: "userSpaceOnUse",
    cx: 0,
    cy: 0,
    r: 1.1,
    gradientTransform: "matrix(26.5 0 0 27.5 50 54)",
  },
  rimLeftTrim: {
    gradientUnits: "userSpaceOnUse",
    cx: 0,
    cy: 0,
    r: 1,
    gradientTransform: "matrix(8 0 0 9 34 32)",
  },
  rimLeft: {
    gradientUnits: "userSpaceOnUse",
    cx: 0,
    cy: 0,
    r: 1.1,
    gradientTransform: "matrix(44 0 0 42 -14 48)",
  },
  rimRight: {
    gradientUnits: "userSpaceOnUse",
    cx: 0,
    cy: 0,
    r: 1.1,
    gradientTransform: "matrix(44 0 0 42 114 48)",
  },
} as const;
