import type { BounceCharacter } from "@rakazo/contracts";
import { avatarPhaseMs } from "./avatar-life.js";
import { shippedHash } from "./bot-avatar-colors.js";
import { cubicBezier } from "./logo-avatar-motion.js";

interface Pose {
  x?: number;
  y?: number;
  rotate?: number;
  scaleX?: number;
  scaleY?: number;
}
type Bezier = readonly [x1: number, y1: number, x2: number, y2: number];
type Keys<T> = readonly (readonly [at: number, value: T])[];

/** One looping move of a part. Both renderers ease each stretch between two keys, as CSS does. */
interface BounceLoop {
  ms: number;
  /** Plays back and forth, so a whole cycle takes twice `ms`. */
  alternate?: true;
  ease: Bezier;
  /** The point that stays put while the part turns or stretches. */
  origin?: readonly [x: number, y: number];
  pose: Keys<Pose>;
  opacity?: Keys<number>;
}

/** `all` carries the whole character. `look` moves the eyes inside the body. */
type BouncePart = "all" | "ball" | "body" | "look";

const IN_OUT: Bezier = [0.42, 0, 0.58, 1];
const HOVER: Bezier = [0.3, 0, 0.6, 1];
const LAUNCH: Bezier = [0.2, 0.6, 0.5, 1];

/**
 * How each character moves: body, eyes and ball together, the way it is named. The one source for
 * the CSS web draws with and the frames native draws, so the two cannot drift.
 */
const MOTION: Record<BounceCharacter, Partial<Record<BouncePart, BounceLoop>>> = {
  float: {
    ball: {
      ms: 1400,
      alternate: true,
      ease: HOVER,
      pose: [
        [0, { y: 9 }],
        [1, { y: -8 }],
      ],
    },
    body: {
      ms: 1400,
      alternate: true,
      ease: HOVER,
      origin: [100, 190],
      pose: [
        [0, { scaleX: 1.045, scaleY: 0.93 }],
        [1, { scaleX: 0.985, scaleY: 1.02 }],
      ],
    },
    look: {
      ms: 1400,
      alternate: true,
      ease: IN_OUT,
      pose: [
        [0, { y: 1 }],
        [1, { y: -6 }],
      ],
    },
  },
  hug: {
    all: {
      ms: 2200,
      alternate: true,
      ease: IN_OUT,
      origin: [100, 190],
      pose: [
        [0, { rotate: -5 }],
        [1, { rotate: 5 }],
      ],
    },
    ball: {
      ms: 1100,
      alternate: true,
      ease: IN_OUT,
      pose: [
        [0, { y: 3 }],
        [1, { y: -9 }],
      ],
    },
    body: {
      ms: 1100,
      alternate: true,
      ease: IN_OUT,
      origin: [100, 190],
      pose: [
        [0, { scaleX: 1.02, scaleY: 0.96 }],
        [1, { scaleX: 0.98, scaleY: 1.03 }],
      ],
    },
    look: {
      ms: 4400,
      ease: IN_OUT,
      pose: [
        [0, { y: 0 }],
        [0.3, { y: 0 }],
        [0.45, { y: -7 }],
        [0.85, { y: -7 }],
        [1, { y: 0 }],
      ],
    },
  },
  gate: {
    ball: {
      ms: 5000,
      ease: [0.5, 0, 0.5, 1],
      pose: [
        [0, { x: -75 }],
        [0.38, { x: 0 }],
        [0.64, { x: 0 }],
        [1, { x: 75 }],
      ],
      opacity: [
        [0, 0],
        [0.1, 1],
        [0.92, 1],
        [1, 0],
      ],
    },
    body: {
      ms: 5000,
      ease: IN_OUT,
      origin: [100, 190],
      pose: [
        [0, { scaleX: 1, scaleY: 1 }],
        [0.16, { scaleX: 1, scaleY: 1 }],
        [0.3, { scaleX: 0.97, scaleY: 1.05 }],
        [0.42, { scaleX: 1.03, scaleY: 0.96 }],
        [0.5, { scaleX: 1, scaleY: 1 }],
        [0.6, { scaleX: 1, scaleY: 1 }],
        [0.72, { scaleX: 0.97, scaleY: 1.05 }],
        [0.84, { scaleX: 1.02, scaleY: 0.97 }],
        [1, { scaleX: 1, scaleY: 1 }],
      ],
    },
    look: {
      ms: 5000,
      ease: IN_OUT,
      pose: [
        [0, { x: -10, y: 5 }],
        [0.14, { x: -10, y: 5 }],
        [0.38, { x: 0, y: 9 }],
        [0.64, { x: 0, y: 9 }],
        [0.88, { x: 10, y: 5 }],
        [1, { x: 10, y: 5 }],
      ],
    },
  },
  loop: {
    ball: {
      ms: 4000,
      ease: [0.6, 0.05, 0.4, 0.95],
      origin: [97, 106],
      pose: [
        [0, { rotate: 0 }],
        [0.14, { rotate: 0 }],
        [1, { rotate: 360 }],
      ],
    },
    body: {
      ms: 4000,
      ease: IN_OUT,
      origin: [97, 185],
      pose: [
        [0, { rotate: 0 }],
        [0.1, { rotate: 0 }],
        [0.3, { rotate: 9 }],
        [0.58, { rotate: -4 }],
        [0.82, { rotate: -10 }],
        [1, { rotate: 0 }],
      ],
    },
    look: {
      ms: 4000,
      ease: IN_OUT,
      pose: [
        [0, { x: 6, y: -7 }],
        [0.12, { x: 6, y: -7 }],
        [0.36, { x: 8, y: 3 }],
        [0.58, { x: -4, y: 5 }],
        [0.8, { x: -8, y: -5 }],
        [1, { x: 6, y: -7 }],
      ],
    },
  },
  spring: {
    ball: {
      ms: 800,
      alternate: true,
      ease: LAUNCH,
      pose: [
        [0, { y: 30 }],
        [0.1, { y: 30 }],
        [1, { y: 0 }],
      ],
    },
    body: {
      ms: 800,
      alternate: true,
      ease: LAUNCH,
      origin: [100, 192],
      pose: [
        [0, { scaleX: 1.05, scaleY: 0.84 }],
        [0.14, { scaleX: 1.04, scaleY: 0.87 }],
        [0.7, { scaleX: 0.98, scaleY: 1.02 }],
        [1, { scaleX: 1, scaleY: 1 }],
      ],
    },
  },
  slide: {
    ball: {
      ms: 3000,
      ease: [0.5, 0, 0.8, 0.6],
      pose: [
        [0, { x: -37, y: -49 }],
        [0.62, { x: 0, y: 0 }],
        [0.8, { x: 0, y: 0 }],
        [1, { x: 26, y: 30 }],
      ],
      opacity: [
        [0, 0],
        [0.16, 1],
        [0.62, 1],
        [0.8, 1],
        [1, 0],
      ],
    },
    body: {
      ms: 3000,
      ease: IN_OUT,
      origin: [100, 190],
      pose: [
        [0, { rotate: 0 }],
        [0.2, { rotate: -4 }],
        [0.64, { rotate: 4 }],
        [0.84, { rotate: 2 }],
        [1, { rotate: 0 }],
      ],
    },
    look: {
      ms: 3000,
      ease: IN_OUT,
      pose: [
        [0, { x: 6, y: -9 }],
        [0.18, { x: 6, y: -9 }],
        [0.62, { x: 10, y: 0 }],
        [0.8, { x: 10, y: 0 }],
        [1, { x: 8, y: 7 }],
      ],
    },
  },
  duo: {
    ball: {
      ms: 1600,
      alternate: true,
      ease: IN_OUT,
      pose: [
        [0, { x: -70, y: -9 }],
        [0.12, { x: -70, y: -9 }],
        [0.34, { x: -46, y: -24 }],
        [0.62, { x: -14, y: -13 }],
        [0.88, { x: 4, y: 20 }],
        [1, { x: 4, y: 20 }],
      ],
    },
    body: {
      ms: 1600,
      alternate: true,
      ease: IN_OUT,
      origin: [100, 190],
      pose: [
        [0, { rotate: -3, scaleY: 0.96 }],
        [0.4, { rotate: 0, scaleY: 1.02 }],
        [1, { rotate: 3, scaleY: 0.96 }],
      ],
    },
    look: {
      ms: 1600,
      alternate: true,
      ease: IN_OUT,
      pose: [
        [0, { x: -5, y: -5 }],
        [1, { x: 5, y: -4 }],
      ],
    },
  },
};

/** How open the eyes are; every character blinks alike. */
const BLINK: Pick<BounceLoop, "ms" | "ease"> & { lid: Keys<number> } = {
  ms: 5400,
  ease: [0.25, 0.1, 0.25, 1],
  lid: [
    [0, 1],
    [0.93, 1],
    [0.955, 0.08],
    [0.98, 1],
    [1, 1],
  ],
};

const cycleMs = (loop: Pick<BounceLoop, "ms" | "alternate">) => loop.ms * (loop.alternate ? 2 : 1);
const commonDivisor = (a: number, b: number): number => (b === 0 ? a : commonDivisor(b, a % b));

/** The shortest time in which every part of a character, blinks included, completes whole cycles. */
export function bounceLoopMs(character: BounceCharacter): number {
  return [...Object.values(MOTION[character]), BLINK]
    .map(cycleMs)
    .reduce((loop, cycle) => (loop * cycle) / commonDivisor(loop, cycle));
}

/** Keeps bots drawn as the same character out of step; copies of one bot still match. */
export function bouncePhaseMs(identity: string): number {
  return avatarPhaseMs(shippedHash(identity));
}

type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number];
export interface BounceFrame {
  ball: Matrix;
  ballOpacity: number;
  body: Matrix;
  /** Inside the body. */
  look: Matrix;
  /** 1 is open; the lids close toward the middle of each eye. */
  lid: number;
}

/** The key just left, the one ahead, and how far along the eased way between them. */
function stretch<T>(
  keys: Keys<T>,
  { ms, alternate, ease }: Pick<BounceLoop, "ms" | "alternate" | "ease">,
  elapsedMs: number,
): { from: T; to: T; amount: number } {
  "worklet";
  const passes = elapsedMs / ms;
  const pass = Math.floor(passes);
  const progress = alternate && pass % 2 !== 0 ? 1 - (passes - pass) : passes - pass;
  let next = 1;
  while (next < keys.length - 1 && progress > keys[next]![0]) next += 1;
  const [start, from] = keys[next - 1]!;
  const [end, to] = keys[next]!;
  const [x1, y1, x2, y2] = ease;
  return { from, to, amount: cubicBezier((progress - start) / (end - start), x1, y1, x2, y2) };
}

function level(
  keys: Keys<number>,
  loop: Pick<BounceLoop, "ms" | "alternate" | "ease">,
  elapsedMs: number,
  strength: number,
): number {
  "worklet";
  const { from, to, amount } = stretch(keys, loop, elapsedMs);
  return 1 + (from + (to - from) * amount - 1) * strength;
}

function place(loop: BounceLoop | undefined, elapsedMs: number, strength: number): Matrix {
  "worklet";
  if (!loop) return [1, 0, 0, 1, 0, 0];
  const { from, to, amount } = stretch(loop.pose, loop, elapsedMs);
  const mix = (left: number, right: number) => left + (right - left) * amount;
  const turn = mix(from.rotate ?? 0, to.rotate ?? 0);
  // Past half a turn the short way back to rest is onward.
  const angle = ((turn > 180 ? turn - 360 : turn) * strength * Math.PI) / 180;
  const scaleX = 1 + (mix(from.scaleX ?? 1, to.scaleX ?? 1) - 1) * strength;
  const scaleY = 1 + (mix(from.scaleY ?? 1, to.scaleY ?? 1) - 1) * strength;
  const a = Math.cos(angle) * scaleX;
  const b = Math.sin(angle) * scaleX;
  const c = -Math.sin(angle) * scaleY;
  const d = Math.cos(angle) * scaleY;
  const [x, y] = loop.origin ?? [0, 0];
  return [
    a,
    b,
    c,
    d,
    x + mix(from.x ?? 0, to.x ?? 0) * strength - a * x - c * y,
    y + mix(from.y ?? 0, to.y ?? 0) * strength - b * x - d * y,
  ];
}

function within(outer: Matrix, inner: Matrix): Matrix {
  "worklet";
  const [a, b, c, d, e, f] = outer;
  return [
    a * inner[0] + c * inner[1],
    b * inner[0] + d * inner[1],
    a * inner[2] + c * inner[3],
    b * inner[2] + d * inner[3],
    a * inner[4] + c * inner[5] + e,
    b * inner[4] + d * inner[5] + f,
  ];
}

/**
 * The same motion as `bounceCss` at one moment, for a renderer that runs no CSS. A `strength` of 0
 * is the still drawing and 1 the full motion, so a character can ease in and out of moving.
 */
export function bounceFrame(
  character: BounceCharacter,
  elapsedMs: number,
  strength = 1,
): BounceFrame {
  "worklet";
  const { all, ball, body, look } = MOTION[character];
  const whole = place(all, elapsedMs, strength);
  return {
    ball: within(whole, place(ball, elapsedMs, strength)),
    ballOpacity: ball?.opacity ? level(ball.opacity, ball, elapsedMs, strength) : 1,
    body: within(whole, place(body, elapsedMs, strength)),
    look: place(look, elapsedMs, strength),
    lid: level(BLINK.lid, BLINK, elapsedMs, strength),
  };
}

const percent = (at: number) => `${Number((at * 100).toFixed(2))}%`;

/** One transform per key, each with the same functions so the browser mixes them one by one. */
function transforms(keys: Keys<Pose>): [at: number, declaration: string][] {
  const uses = (...channels: (keyof Pose)[]) =>
    keys.some(([, pose]) => channels.some((channel) => pose[channel] !== undefined));
  const moves = uses("x", "y");
  const turns = uses("rotate");
  const scales = uses("scaleX", "scaleY");
  return keys.map(([at, { x = 0, y = 0, rotate = 0, scaleX = 1, scaleY = 1 }]) => [
    at,
    `transform:${[
      ...(moves ? [`translate(${x}px,${y}px)`] : []),
      ...(turns ? [`rotate(${rotate}deg)`] : []),
      ...(scales ? [`scale(${scaleX},${scaleY})`] : []),
    ].join(" ")}`,
  ]);
}

function keyframes(name: string, declarations: [at: number, declaration: string][]): string {
  const steps = new Map<number, string[]>();
  for (const [at, declaration] of declarations)
    steps.set(at, [...(steps.get(at) ?? []), declaration]);
  const rules = [...steps].map(([at, list]) => `${percent(at)}{${list.join(";")}}`);
  return `@keyframes ${name}{${rules.join("")}}`;
}

/** The motion for `bounceSvgContent`, starting `phaseMs` in. */
export function bounceCss(character: BounceCharacter, phaseMs: number): string {
  const scope = `.bounce-${character}`;
  const run = (
    name: string,
    { ms, alternate, ease }: Pick<BounceLoop, "ms" | "alternate" | "ease">,
  ) =>
    `animation:${name} ${ms}ms cubic-bezier(${ease.join()}) -${phaseMs}ms infinite${alternate ? " alternate" : ""}`;
  const parts = Object.entries(MOTION[character]).map(([part, loop]) => {
    const name = `bounce-${character}-${part}`;
    const origin = loop.origin
      ? `transform-origin:${loop.origin.map((at) => `${at}px`).join(" ")};`
      : "";
    const fades = (loop.opacity ?? []).map(
      ([at, opacity]) => [at, `opacity:${opacity}`] satisfies [number, string],
    );
    return (
      `${part === "all" ? scope : `${scope} .${part}`}{${origin}${run(name, loop)}}` +
      keyframes(name, [...transforms(loop.pose), ...fades])
    );
  });
  const lids = BLINK.lid.map(
    ([at, open]) => [at, `transform:scaleY(${open})`] satisfies [number, string],
  );
  return (
    parts.join("") +
    `${scope} .eyes>*{transform-box:fill-box;transform-origin:center;${run("bounce-blink", BLINK)}}` +
    keyframes("bounce-blink", lids)
  );
}
