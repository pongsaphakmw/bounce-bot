import { ph, t } from "@lingui/core/macro";
import type {
  GoalActivityCall,
  GoalActivityEntry,
  GoalCriterionProgress,
  ToolCallOutcome,
} from "@rakazo/contracts";
import { formatRelativeTime, runStatusLabel } from "@rakazo/i18n/activity";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Chevron } from "../../components/ui/row-accessories";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useGoalActivity } from "../../lib/goals/goal-activity";
import { goalStateLabel } from "../../lib/goals/goal-state-label";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useSideInsets } from "../../lib/layout/side-insets";
import { goalEventLabel } from "../../lib/messages/goal-event-label";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";

const MONOSPACE = Platform.OS === "ios" ? "Menlo" : "monospace";

/** A goal's activity log, opened from a bot's profile: the goal, then its chat's runs and changes. */
export default function GoalActivityScreen() {
  const router = useRouter();
  const {
    goalId = "",
    botId = "",
    name,
  } = useLocalSearchParams<{ goalId?: string; botId?: string; name?: string }>();
  const sideInsets = useSideInsets();
  const styles = useThemedStyles(createStyles);
  const log = useGoalActivity(goalId);
  useScreenHeader({
    ...(name ? { title: name } : {}),
    action: botId
      ? {
          label: t`Open chat`,
          prominence: "secondary",
          onPress: () =>
            router.push({ pathname: "/thread", params: { botId, ...(name ? { name } : {}) } }),
        }
      : null,
  });
  // A goal met or cleared meanwhile has no log left to show: leave once, whatever re-renders.
  const back = useRef(router.back);
  back.current = router.back;
  useEffect(() => {
    if (log.gone) back.current();
  }, [log.gone]);
  const goal = log.goal;
  return (
    <FlatList
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      data={log.entries ?? []}
      keyExtractor={(entry) => entry.id}
      renderItem={({ item }) => <EntryRow entry={item} />}
      ListHeaderComponent={
        <View style={styles.header}>
          {goal ? (
            <>
              {/* Its criteria repeat it in full below. */}
              <Text
                selectable
                numberOfLines={goal.criteria ? 1 : undefined}
                style={styles.condition}
              >
                {goal.condition}
              </Text>
              <View style={styles.byline}>
                <Text style={[styles.secondary, goal.state === "stalled" && styles.warning]}>
                  {goalStateLabel(goal)}
                </Text>
                <Text style={styles.secondary}>
                  {t`Turn ${ph({ turns: goal.turns })} of ${ph({ maxTurns: goal.maxTurns })}`}
                </Text>
              </View>
              {goal.verifyCommand ? (
                <Text selectable numberOfLines={2} style={styles.command}>
                  {goal.verifyCommand}
                </Text>
              ) : null}
              {goal.lastReason ? <Text style={styles.secondary}>{goal.lastReason}</Text> : null}
              {goal.criteria?.map((criterion, index) => (
                <CriterionRow key={index} criterion={criterion} />
              ))}
            </>
          ) : log.error && !log.gone ? null : (
            <ActivityIndicator color={native.secondaryLabel} />
          )}
          {log.error && !log.gone ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {errorText(log.error)}
            </Text>
          ) : null}
        </View>
      }
      onEndReached={log.hasOlder && !log.loadingOlder ? log.loadOlder : undefined}
      ListFooterComponent={
        log.loadingOlder ? <ActivityIndicator color={native.secondaryLabel} /> : undefined
      }
    />
  );
}

function EntryRow({ entry }: { entry: GoalActivityEntry }) {
  const dateLocale = useDateLocale();
  const styles = useThemedStyles(createStyles);
  const time = formatRelativeTime(entry.at, dateLocale);
  if (entry.kind === "event")
    return (
      <View style={styles.event}>
        <Text style={styles.time}>{time}</Text>
        <Text style={[styles.secondary, styles.grow]}>
          {goalEventLabel({
            kind: "goal_event",
            change: entry.change,
            turns: entry.turns ?? undefined,
            pauseReason: entry.pauseReason ?? undefined,
          })}
        </Text>
      </View>
    );
  return (
    <View style={styles.run}>
      <View style={styles.byline}>
        <Text style={styles.time}>{time}</Text>
        {entry.turn ? (
          <Text style={styles.secondary}>{t`Turn ${ph({ turn: entry.turn })}`}</Text>
        ) : null}
        <Text style={[styles.secondary, styles.status, entry.status === "failed" && styles.error]}>
          {runStatusLabel(entry.status)}
        </Text>
      </View>
      {entry.calls.map((call, index) => (
        <CallRow key={index} call={call} />
      ))}
    </View>
  );
}

function CriterionRow({ criterion }: { criterion: GoalCriterionProgress }) {
  const styles = useThemedStyles(createStyles);
  const [open, setOpen] = useState(false);
  const { text, met, evidence } = criterion;
  const state = met ? t`Met` : t`Not met`;
  return (
    <View style={styles.criterion}>
      <Pressable
        accessible
        accessibilityRole={evidence.length ? "button" : undefined}
        accessibilityLabel={`${state}: ${text}`}
        accessibilityState={evidence.length ? { expanded: open } : undefined}
        disabled={evidence.length === 0}
        onPress={() => setOpen((shown) => !shown)}
        style={styles.criterionLine}
      >
        <Text style={[styles.mark, styles.secondary]}>{met ? "✓" : "○"}</Text>
        <Text style={[styles.criterionText, styles.grow]}>{text}</Text>
        {evidence.length ? <Chevron expanded={open} /> : null}
      </Pressable>
      {open ? (
        <View style={styles.evidence}>
          {evidence.map((item, index) =>
            item.kind === "call" ? (
              <CallRow key={index} call={item.call} />
            ) : (
              <Text key={index} selectable numberOfLines={3} style={styles.callText}>
                {`“${item.text}”`}
              </Text>
            ),
          )}
        </View>
      ) : null}
    </View>
  );
}

function CallRow({ call }: { call: GoalActivityCall }) {
  const styles = useThemedStyles(createStyles);
  const { activity, command } = call;
  // The command is the end of the line the chat showed, set as code.
  const lead =
    activity && command && activity.endsWith(command) ? activity.slice(0, -command.length) : null;
  return (
    <View style={styles.call}>
      <OutcomeMark outcome={call.outcome} />
      <Text selectable style={[styles.callText, styles.grow]}>
        {lead !== null ? (
          <>
            {lead}
            <Text style={styles.command}>{command}</Text>
          </>
        ) : (
          (activity ?? call.name)
        )}
      </Text>
      {call.count > 1 ? <Text style={styles.time}>{`×${call.count}`}</Text> : null}
    </View>
  );
}

function OutcomeMark({ outcome }: { outcome: ToolCallOutcome | null }) {
  const styles = useThemedStyles(createStyles);
  if (!outcome)
    return (
      <Text accessible={false} style={[styles.mark, styles.secondary]}>
        ○
      </Text>
    );
  const mark = {
    succeeded: { glyph: "✓", label: t`Done`, style: styles.secondary },
    failed: { glyph: "✕", label: t`Failed`, style: styles.error },
    stopped: { glyph: "■", label: t`Stopped`, style: styles.secondary },
  }[outcome];
  return (
    <Text accessibilityLabel={mark.label} style={[styles.mark, mark.style]}>
      {mark.glyph}
    </Text>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { padding: 16, gap: 4 },
    header: { gap: 6, marginBottom: 12 },
    condition: { color: native.label, fontSize: 20, fontWeight: "600", lineHeight: 26 },
    secondary: { color: native.secondaryLabel, fontSize: 14, lineHeight: 19 },
    warning: { color: tokens.warning },
    error: { color: tokens.destructive },
    command: { color: native.label, fontFamily: MONOSPACE, fontSize: 13 },
    event: {
      flexDirection: "row",
      alignItems: "baseline",
      gap: 10,
      paddingVertical: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: native.separator,
    },
    run: {
      gap: 3,
      paddingVertical: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: native.separator,
    },
    byline: { flexDirection: "row", alignItems: "baseline", gap: 10 },
    time: { color: native.secondaryLabel, fontSize: 14, fontVariant: ["tabular-nums"] },
    status: { marginStart: "auto" },
    call: { flexDirection: "row", alignItems: "baseline", gap: 8 },
    mark: { width: 14, fontSize: 12 },
    criterion: { gap: 4 },
    criterionLine: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 },
    criterionText: { color: native.label, fontSize: 16, lineHeight: 22 },
    evidence: { gap: 3, paddingStart: 22, paddingBottom: 8 },
    callText: { color: native.label, fontSize: 15, lineHeight: 20 },
    grow: { flex: 1 },
  });
}
