import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { HeldStep, RehearsalList } from "@rakazo/contracts";
import { approvalOutcomeLabel } from "@rakazo/i18n/approval-outcome";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadCard } from "./ThreadCard";

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 6 },
  title: { ...typeScale.caption, fontWeight: fontWeight.medium },
  summary: { ...typeScale.body, marginTop: 6 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 10 },
  text: { ...typeScale.body, flex: 1 },
  detail: { ...typeScale.secondary, paddingBottom: 10 },
  more: { ...typeScale.secondary, paddingVertical: 10 },
});

/** What a rehearsal would have done, each step in the words its approval card uses. */
export function RehearsalCard({ rehearsal: { held, more } }: { rehearsal: RehearsalList }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const divider = { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: tokens.border };
  return (
    <ThreadCard testID="rehearsal-card">
      <View style={styles.header}>
        <NativeSymbol
          ios="list.bullet"
          android="list-outline"
          size={15}
          color={tokens.mutedForeground}
        />
        <Text accessibilityRole="header" style={[styles.title, { color: tokens.mutedForeground }]}>
          {t`Rehearsal`}
        </Text>
      </View>
      <Text style={[styles.summary, { color: tokens.foreground }]}>
        {held.length ? t`These steps were not carried out.` : t`Nothing would have changed.`}
      </Text>
      {held.map((step, index) => (
        <View key={index} style={index > 0 && divider}>
          <HeldRow step={step} />
        </View>
      ))}
      {more ? (
        <Text
          style={[styles.more, divider, { color: tokens.mutedForeground }]}
        >{t`${ph({ count: more })} more`}</Text>
      ) : null}
    </ThreadCard>
  );
}

function HeldRow({ step }: { step: HeldStep }) {
  const tokens = useMobileTokens();
  const locale = useDateLocale();
  const [expanded, setExpanded] = useState(false);
  const title = (
    <Text style={[styles.text, { color: tokens.foreground }]}>
      {approvalOutcomeLabel(step.outcome, locale) ?? step.title}
    </Text>
  );
  if (!step.detail) return <View style={styles.row}>{title}</View>;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((open) => !open)}
        style={styles.row}
      >
        {title}
        <NativeSymbol
          ios={expanded ? "chevron.down" : "chevron.right"}
          android={expanded ? "chevron-down" : "chevron-forward"}
          size={11}
          color={tokens.mutedForeground}
        />
      </Pressable>
      {expanded ? (
        <Text selectable style={[styles.detail, { color: tokens.mutedForeground }]}>
          {step.detail}
        </Text>
      ) : null}
    </>
  );
}
