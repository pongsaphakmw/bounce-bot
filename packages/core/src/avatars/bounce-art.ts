import type { BounceCharacter } from "@rakazo/contracts";
import { ellipse, path } from "./avatar-svg.js";
import { expandHex, hexToOklch, shadeColor } from "./bot-avatar-colors.js";

/** The eyes keep one ink on every body, as on the logo. */
export const BOUNCE_INK = "#0c0e10";
export const BOUNCE_VIEWBOX = "0 0 200 200";

interface BounceEyes {
  left: number;
  right: number;
  cy: number;
  width: number;
  height: number;
}

interface BounceFigure {
  /** What moves as the body, back to front, each piece lit on its own. */
  solids: readonly string[];
  dimple?: { cx: number; cy: number; rx: number };
  eyes: readonly BounceEyes[];
  ball: { cx: number; cy: number; r: number };
  /** The ball passes behind the body instead of in front of it. */
  ballBehind?: true;
}

export const BOUNCE_FIGURES: Record<BounceCharacter, BounceFigure> = {
  float: {
    solids: [
      "M100 62C121 62 142 62.500 155 74C168 86 172 108 171.500 131C171 154 166 172 153 181C140 190 120 190 100 190C80 190 60 190 47 181C34 172 29 154 28.500 131C28 108 32 86 45 74C58 62.500 79 62 100 62Z",
    ],
    dimple: { cx: 100, cy: 71, rx: 25 },
    eyes: [{ left: 78, right: 122, cy: 122, width: 16, height: 35 }],
    ball: { cx: 100, cy: 31, r: 19 },
  },
  hug: {
    solids: [
      "M24 104C24 78 34 64 48 64C62 64 65 76 68 88C72 107 84 117 100 117C116 117 128 107 132 88C135 76 138 64 152 64C166 64 176 78 176 104L176 128C176 170 152 189 100 189C48 189 24 170 24 128Z",
    ],
    eyes: [{ left: 78, right: 122, cy: 148, width: 14.5, height: 29 }],
    ball: { cx: 100, cy: 76, r: 31 },
  },
  gate: {
    solids: [
      "M27 100C27 42 54 16 100 16C146 16 173 42 173 100L173 170C173 183 166 189 154 189L148 189C136 189 130 183 130 171L130 146C130 126 118 114 100 114C82 114 70 126 70 146L70 171C70 183 64 189 52 189L46 189C34 189 27 183 27 170Z",
    ],
    eyes: [{ left: 77, right: 123, cy: 72, width: 16, height: 33 }],
    ball: { cx: 100, cy: 166, r: 22 },
    ballBehind: true,
  },
  loop: {
    solids: [
      "M175.2 117.0A79 79 0 1 1 99.8 27.0A17.6 17.6 0 0 1 106.4 61.6A27 27 0 1 0 137.0 98.1A21.3 21.3 0 0 1 175.2 117.0Z",
    ],
    eyes: [{ left: 70, right: 110, cy: 146, width: 14.5, height: 30 }],
    ball: { cx: 147, cy: 49, r: 23 },
    ballBehind: true,
  },
  spring: {
    solids: [
      "M56 168H144C160 168 168 171 168 180C168 188 160 192 144 192H56C40 192 32 188 32 180C32 171 40 168 56 168Z",
      "M66 146H134C146 146 151 150 151 158C151 166 146 170 134 170H66C54 170 49 166 49 158C49 150 54 146 66 146Z",
      "M66 125H134C146 125 151 129 151 137C151 145 146 149 134 149H66C54 149 49 145 49 137C49 129 54 125 66 125Z",
      "M100 46C146 46 174 54 174 90C174 120 160 129 136 129H64C40 129 26 120 26 90C26 54 54 46 100 46Z",
    ],
    dimple: { cx: 100, cy: 55, rx: 24 },
    eyes: [{ left: 78, right: 122, cy: 92, width: 15, height: 32 }],
    ball: { cx: 100, cy: 18, r: 16 },
  },
  slide: {
    solids: [
      "M16 74C16 40 34 20 62 20C88 20 98 36 112 58C126 82 140 104 164 116C180 124 186 134 186 152C186 178 172 190 146 190L58 190C28 190 16 176 16 148Z",
    ],
    eyes: [{ left: 48, right: 88, cy: 106, width: 15, height: 33 }],
    ball: { cx: 161, cy: 73, r: 23 },
  },
  duo: {
    solids: [
      "M20 124C20 78 36 56 64 56C92 56 101 78 104 102C110 91 122 86 138 86C166 86 181 105 181 136L181 150C181 179 160 190 100 190C40 190 20 179 20 150Z",
    ],
    eyes: [
      { left: 50, right: 80, cy: 109, width: 12, height: 27 },
      { left: 126, right: 156, cy: 136, width: 12, height: 27 },
    ],
    ball: { cx: 134, cy: 45, r: 19 },
  },
};

interface BouncePaint {
  base: string;
  light: string;
  lighter: string;
  lightest: string;
  dark: string;
  darker: string;
  darkest: string;
}

/** White needs its own steps: lighter tints of it would vanish on a white page. */
const WHITE: BouncePaint = {
  base: "#d6deea",
  light: "#e0e6f0",
  lighter: "#e9eef5",
  lightest: "#f3f6fa",
  dark: "#c3ccdb",
  darker: "#aab5c8",
  darkest: "#8792a8",
};

/** Every tone of a character comes from its bot's one color. */
export function bouncePaint(color: string): BouncePaint {
  const base = `#${expandHex(color).toLowerCase()}`;
  if (base === "#ffffff") return WHITE;
  const hue = (hexToOklch(base)[2] * 180) / Math.PI;
  // Orange and yellow lean red in shadow.
  const warm = hue > 45 && hue < 110 ? -1 : 0;
  return {
    base,
    light: shadeColor(base, 0.06, 0.92),
    lighter: shadeColor(base, 0.12, 0.7),
    lightest: shadeColor(base, 0.22, 0.34),
    dark: shadeColor(base, -0.06, 1.04, 5 * warm),
    darker: shadeColor(base, -0.13, 1.05, 11 * warm),
    darkest: shadeColor(base, -0.24, 1, 17 * warm),
  };
}

type Stop = readonly [offset: number, tone: keyof BouncePaint, opacity?: number];

/** The skin, shared by the SVG text below and the native renderer. */
export const BOUNCE_LIGHTING = {
  body: {
    at: { cx: "64%", cy: "24%", r: "86%" },
    stops: [
      [0, "lighter"],
      [0.34, "light"],
      [0.62, "base"],
      [1, "dark"],
    ],
  },
  shade: {
    at: { gradientUnits: "userSpaceOnUse", cx: 30, cy: 180, r: 118 },
    stops: [
      [0, "darkest", 0.85],
      [0.5, "darker", 0.42],
      [1, "darkest", 0],
    ],
  },
  ball: {
    at: { cx: "64%", cy: "28%", r: "74%" },
    stops: [
      [0, "lightest"],
      [0.4, "light"],
      [1, "dark"],
    ],
  },
  rim: {
    at: { x1: "0%", y1: "100%", x2: "100%", y2: "0%" },
    stops: [
      [0, "lighter", 0],
      [0.55, "lightest", 0.18],
      [1, "lightest", 0.9],
    ],
  },
} as const satisfies Record<
  string,
  { at: Record<string, string | number>; stops: readonly Stop[] }
>;
/** Half of this shows: the solid it runs around clips the rest. */
export const BOUNCE_RIM_WIDTH = 5;
export const BOUNCE_DIMPLE = { flatten: 0.23, opacity: 0.55 } as const;

/**
 * Prefixes the ids a drawing points at. Two drawings share one only when every definition behind
 * it is the same, so any number can sit in one document.
 */
export function bounceArtId(character: BounceCharacter, paint: BouncePaint) {
  return `bounce-${character}-${paint.base.slice(1)}`;
}

/** The drawing as SVG content; groups carry the class names `bounceCss` moves. */
export function bounceSvgContent(character: BounceCharacter, color: string) {
  const figure = BOUNCE_FIGURES[character];
  const paint = bouncePaint(color);
  const id = bounceArtId(character, paint);
  const gradient = (name: keyof typeof BOUNCE_LIGHTING) => {
    const { at, stops } = BOUNCE_LIGHTING[name];
    const tag = name === "rim" ? "linearGradient" : "radialGradient";
    const place = Object.entries(at).map(([key, value]) => ` ${key}="${value}"`);
    const steps = (stops as readonly Stop[]).map(
      ([offset, tone, opacity = 1]) =>
        `<stop offset="${offset}" stop-color="${paint[tone]}" stop-opacity="${opacity}"/>`,
    );
    return `<${tag} id="${id}-${name}"${place.join("")}>${steps.join("")}</${tag}>`;
  };
  const fill = (name: keyof typeof BOUNCE_LIGHTING) => `url(#${id}-${name})`;
  const solid = (d: string, index: number) =>
    `<clipPath id="${id}-${index}"><path d="${d}"/></clipPath>` +
    path(d, fill("body"), "") +
    path(d, fill("shade"), "") +
    `<g clip-path="url(#${id}-${index})">${path(d, "none", `stroke="${fill("rim")}" stroke-width="${BOUNCE_RIM_WIDTH}"`)}</g>`;
  const dimple = figure.dimple
    ? ellipse(
        figure.dimple.cx,
        figure.dimple.cy,
        figure.dimple.rx,
        figure.dimple.rx * BOUNCE_DIMPLE.flatten,
        paint.darker,
        `opacity="${BOUNCE_DIMPLE.opacity}"`,
      )
    : "";
  const eyes = figure.eyes.map(({ left, right, cy, width, height }) => {
    const pill = (cx: number) =>
      `<rect x="${cx - width / 2}" y="${cy - height / 2}" width="${width}" height="${height}" rx="${width / 2}" fill="${BOUNCE_INK}"/>`;
    return `<g class="look"><g class="eyes">${pill(left)}${pill(right)}</g></g>`;
  });
  const { cx, cy, r } = figure.ball;
  const ball = `<g class="ball">${ellipse(cx, cy, r, r, fill("ball"), "")}</g>`;
  const body = `<g class="body">${figure.solids.map(solid).join("")}${dimple}${eyes.join("")}</g>`;
  const defs = (["body", "shade", "ball", "rim"] as const).map(gradient).join("");
  return `<defs>${defs}</defs><g class="bounce-${character}">${figure.ballBehind ? ball + body : body + ball}</g>`;
}
