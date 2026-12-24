import type { BounceCharacter } from "@rakazo/contracts";
import type { AvatarMotionMode } from "@rakazo/core";
import type { BounceFrame } from "@rakazo/core/illustrated-avatar";
import {
  BOUNCE_DIMPLE,
  BOUNCE_FIGURES,
  BOUNCE_INK,
  BOUNCE_RIM_WIDTH,
  BOUNCE_VIEWBOX,
  bounceArtId,
  bounceFrame,
  bounceLoopMs,
  bouncePaint,
  bouncePhaseMs,
  BOUNCE_LIGHTING as lighting,
} from "@rakazo/core/illustrated-avatar";
import { useEffect, useMemo } from "react";
import type { SharedValue } from "react-native-reanimated";
import Animated, {
  Easing,
  useAnimatedProps,
  useDerivedValue,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import Svg, {
  ClipPath,
  Defs,
  Ellipse,
  G,
  LinearGradient,
  Path,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";
import { AWAKE_MS, useAvatarOnScreen } from "../../lib/bots/avatar-life";
import { useLogoAvatarClock } from "../../lib/bots/logo-avatar-clock";

const AnimatedG = Animated.createAnimatedComponent(G);

type Paint = ReturnType<typeof bouncePaint>;

/**
 * The native drawing of a Bounce family character. SVG text runs no CSS here, so the shared motion
 * is sampled on the UI thread instead, by the same rules as the logo avatar.
 */
export function BounceAvatar({
  character,
  color,
  identity,
  size,
  motion,
  busy,
}: {
  character: BounceCharacter;
  color: string;
  identity: string;
  size: number;
  motion: AvatarMotionMode;
  busy: boolean;
}) {
  const figure = BOUNCE_FIGURES[character];
  const paint = useMemo(() => bouncePaint(color), [color]);
  const id = bounceArtId(character, paint);
  const reduced = useReducedMotion();
  const onScreen = useAvatarOnScreen();
  const canMove = size >= 24 && motion !== "static" && (motion !== "lazy" || busy);
  const moving = canMove && onScreen && !reduced;
  const milliseconds = useLogoAvatarClock(moving, bounceLoopMs(character));
  const phase = bouncePhaseMs(identity);
  // The ball travels far, so motion eases out of the still drawing and back rather than jumping.
  const strength = useSharedValue(moving ? 1 : 0);
  useEffect(() => {
    strength.value = withTiming(moving ? 1 : 0, {
      duration: AWAKE_MS,
      easing: Easing.inOut(Easing.cubic),
    });
  }, [moving, strength]);
  const frame = useDerivedValue(() =>
    bounceFrame(character, milliseconds.value + phase, strength.value),
  );
  const ballProps = useAnimatedProps(() => ({
    opacity: frame.value.ballOpacity,
    matrix: frame.value.ball,
  }));
  const bodyProps = useAnimatedProps(() => ({ opacity: 1, matrix: frame.value.body }));
  const { cx, cy, r } = figure.ball;
  const ball = (
    <AnimatedG animatedProps={ballProps}>
      <Ellipse cx={cx} cy={cy} rx={r} ry={r} fill={`url(#${id}-ball)`} />
    </AnimatedG>
  );
  return (
    <Svg width={size} height={size} viewBox={BOUNCE_VIEWBOX} accessible={false}>
      <Defs>
        {(["body", "shade", "ball"] as const).map((name) => (
          <RadialGradient key={name} id={`${id}-${name}`} {...lighting[name].at}>
            {stops(paint, lighting[name].stops)}
          </RadialGradient>
        ))}
        <LinearGradient id={`${id}-rim`} {...lighting.rim.at}>
          {stops(paint, lighting.rim.stops)}
        </LinearGradient>
        {figure.solids.map((d, index) => (
          <ClipPath key={d} id={`${id}-${index}`}>
            <Path d={d} />
          </ClipPath>
        ))}
      </Defs>
      {figure.ballBehind ? ball : null}
      <AnimatedG animatedProps={bodyProps}>
        {figure.solids.map((d, index) => (
          <G key={d}>
            <Path d={d} fill={`url(#${id}-body)`} />
            <Path d={d} fill={`url(#${id}-shade)`} />
            <G clipPath={`url(#${id}-${index})`}>
              <Path d={d} fill="none" stroke={`url(#${id}-rim)`} strokeWidth={BOUNCE_RIM_WIDTH} />
            </G>
          </G>
        ))}
        {figure.dimple ? (
          <Ellipse
            cx={figure.dimple.cx}
            cy={figure.dimple.cy}
            rx={figure.dimple.rx}
            ry={figure.dimple.rx * BOUNCE_DIMPLE.flatten}
            fill={paint.darker}
            opacity={BOUNCE_DIMPLE.opacity}
          />
        ) : null}
        {figure.eyes.map((eyes) => (
          <Eyes key={eyes.left} {...eyes} frame={frame} />
        ))}
      </AnimatedG>
      {figure.ballBehind ? null : ball}
    </Svg>
  );
}

function stops(
  paint: Paint,
  list: readonly (readonly [offset: number, tone: keyof Paint, opacity?: number])[],
) {
  return list.map(([offset, tone, opacity = 1]) => (
    <Stop key={offset} offset={offset} stopColor={paint[tone]} stopOpacity={opacity} />
  ));
}

/** One pair of eyes; both share a middle, so one group can look around and blink. */
function Eyes({
  left,
  right,
  cy,
  width,
  height,
  frame,
}: (typeof BOUNCE_FIGURES)[BounceCharacter]["eyes"][number] & { frame: SharedValue<BounceFrame> }) {
  const props = useAnimatedProps(() => {
    const { look, lid } = frame.value;
    return { opacity: 1, matrix: [1, 0, 0, lid, look[4], look[5] + cy * (1 - lid)] };
  });
  return (
    <AnimatedG animatedProps={props}>
      {[left, right].map((cx) => (
        <Rect
          key={cx}
          x={cx - width / 2}
          y={cy - height / 2}
          width={width}
          height={height}
          rx={width / 2}
          fill={BOUNCE_INK}
        />
      ))}
    </AnimatedG>
  );
}
