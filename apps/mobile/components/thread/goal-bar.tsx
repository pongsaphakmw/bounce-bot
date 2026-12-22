import { MenuView } from "@expo/ui/community/menu";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ThreadGoal } from "@rakazo/contracts";
import { parseSpendLimit, spendLimitText } from "@rakazo/contracts";
import { useIsFocused } from "expo-router";
import { useRef } from "react";
import { Alert, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { GoalAction } from "../../lib/goals/goal-actions";
import { goalActions } from "../../lib/goals/goal-actions";
import { goalPauseReasonLabel } from "../../lib/messages/goal-event-label";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { useTextEditDialog } from "../bots/profile-edit-dialog";
import { GlassSurface } from "../native/glass-surface";
import { NativeSymbol } from "../native/native-symbol";

/**
 * The goal set in this bot's chat, one line above the composer: its condition and where it is.
 * Tapping it opens what the person may do with it.
 */
export function GoalBar({
  botId,
  goal,
  width,
}: {
  botId: string;
  goal: ThreadGoal;
  /** The bar's width: the native menu measures its trigger without a horizontal limit. */
  width: number;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  // A failure that arrives after the person left this chat is never shown over another one.
  const focused = useRef(false);
  focused.current = useIsFocused();
  const change = useSave({
    save: ({ action, limitCents }: { action: GoalAction; limitCents?: number }, send) =>
      action === "stop"
        ? send("threads/stop", { botId })
        : action === "clear"
          ? send("goals/clear", { botId })
          : send("goals/resume", { botId, limitCents }),
    onFailed: (error) => {
      if (focused.current) Alert.alert(t`Could not update goal`, errorText(error, t`Try again.`));
    },
  });
  const paused = goal.status === "paused";
  const titles = { stop: t`Stop goal`, resume: t`Resume goal`, clear: t`Clear goal` };
  const entries = goalActions(goal).map((id) => ({
    id,
    title: titles[id],
    destructive: id === "clear",
  }));
  // A goal that reached its limit goes on only with a higher one.
  const reached = paused && goal.pauseReason === "spend_limit" ? (goal.limitCents ?? 0) : null;
  const oldLimit = `$${spendLimitText(reached ?? 0)}`;
  const limitLabel = t`New limit, above ${ph({ oldLimit })}`;
  const askLimit = useTextEditDialog(limitLabel, 12, {
    saveLabel: titles.resume,
    hint: "USD",
    keyboardType: "decimal-pad",
  });
  function act(action: GoalAction) {
    if (action !== "resume" || reached === null) {
      change.run({ action });
      return;
    }
    askLimit.ask("", (text) => {
      const limitCents = parseSpendLimit(text) ?? 0;
      if (limitCents > reached) change.run({ action, limitCents });
      else Alert.alert(limitLabel);
    });
  }
  const status = paused
    ? goal.pauseReason
      ? t`Paused: ${ph({ reason: goalPauseReasonLabel(goal.pauseReason) })}`
      : t`Paused`
    : t`Turn ${ph({ turns: goal.turns })} of ${ph({ maxTurns: goal.maxTurns })}`;
  const row = (
    <View
      accessible
      accessibilityRole={entries.length ? "button" : undefined}
      accessibilityLabel={t`Goal: ${ph({ condition: goal.condition })}. ${ph({ status })}`}
      accessibilityState={{ busy: change.pending }}
      style={{ width, opacity: change.pending ? 0.6 : 1 }}
    >
      <GlassSurface
        style={{
          borderRadius: 999,
          paddingHorizontal: 16,
          paddingVertical: 10,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
        fallbackStyle={{
          borderRadius: 14,
          borderWidth: 1,
          borderColor: tokens.glassStroke,
          backgroundColor: tokens.glassFill,
        }}
      >
        <NativeSymbol ios="flag" android="flag-outline" size={14} color={tokens.mutedForeground} />
        <Text numberOfLines={1} style={{ flex: 1, color: tokens.foreground, fontSize: 14 }}>
          {goal.condition}
        </Text>
        <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>{status}</Text>
      </GlassSurface>
    </View>
  );
  // The menu host drops its child's margin, so the gap above the bar sits on this wrapper.
  return (
    <View style={{ marginTop: 12 }}>
      {entries.length ? (
        <MenuView
          actions={entries.map(({ id, title, destructive }) => ({
            id,
            title,
            ...(destructive ? { attributes: { destructive: true } } : {}),
          }))}
          colorScheme={colorScheme}
          onPressAction={({ nativeEvent }) => {
            const entry = entries.find((candidate) => candidate.id === nativeEvent.event);
            if (entry) act(entry.id);
          }}
        >
          {row}
        </MenuView>
      ) : (
        row
      )}
      {askLimit.dialog}
    </View>
  );
}
