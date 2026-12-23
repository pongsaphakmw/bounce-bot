import { useLingui } from "@lingui/react/macro";
import type { NextStep } from "@rakazo/contracts";
import { NEXT_STEP_TEXT_MAX_LENGTH } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import type { ContextType } from "react";
import { useContext, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { RedoSkippedContext } from "../../lib/thread/redo-skipped";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadCard } from "./ThreadCard";

type ChatTarget = NonNullable<ContextType<typeof RedoSkippedContext>>["target"];

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 6 },
  title: { ...typeScale.caption, fontWeight: "500" },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    paddingVertical: 10,
  },
  // Wide enough to read; the buttons drop below when the row cannot hold both.
  text: { flexGrow: 1, flexShrink: 1, flexBasis: 160 },
  input: { borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 9 },
  end: { flexDirection: "row", alignItems: "center", gap: 4 },
  icon: { minWidth: 40, minHeight: 32 },
});

/** Follow-ups from a meeting. Starting one sends its text, as shown, as the person's message. */
export function NextStepsCard({
  steps,
  messageId,
}: {
  steps: readonly NextStep[];
  messageId: string;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const chat = useContext(RedoSkippedContext);
  const readOnly = useThreadReadOnly();
  return (
    <ThreadCard testID="next-steps-card">
      <View style={styles.header}>
        <NativeSymbol
          ios="checklist"
          android="list-outline"
          size={15}
          color={tokens.mutedForeground}
        />
        <Text accessibilityRole="header" style={[styles.title, { color: tokens.mutedForeground }]}>
          {t`Next steps`}
        </Text>
      </View>
      {steps.map((step, index) => (
        <View
          // A step keeps its place on the card for good.
          key={index}
          style={
            index > 0 && {
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: tokens.border,
            }
          }
        >
          <StepRow
            step={step}
            index={index}
            messageId={messageId}
            target={readOnly ? undefined : chat?.target}
          />
        </View>
      ))}
    </ThreadCard>
  );
}

function StepRow({
  step,
  index,
  messageId,
  target,
}: {
  step: NextStep;
  index: number;
  messageId: string;
  /** Unset where this person cannot write. */
  target?: ChatTarget;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [draft, setDraft] = useState<string>();
  const start = useSave({
    save: (input: { target: ChatTarget; text: string }, send) =>
      send("threads/startNextStep", { ...input.target, messageId, index, text: input.text }),
    // The thread brings the started step back.
    closesScreen: true,
  });
  const editing = draft !== undefined && !step.started;
  const text = (draft ?? step.text).trim();
  return (
    <>
      <View style={styles.row}>
        <View style={styles.text}>
          {editing ? (
            <TextInput
              autoFocus
              multiline
              accessibilityLabel={t`Edit`}
              maxLength={NEXT_STEP_TEXT_MAX_LENGTH}
              value={draft}
              editable={!start.pending}
              onChangeText={setDraft}
              style={[
                typeScale.body,
                styles.input,
                { borderColor: tokens.border, color: tokens.foreground },
              ]}
            />
          ) : (
            <Text
              style={[
                typeScale.body,
                { color: step.started ? tokens.mutedForeground : tokens.foreground },
              ]}
            >
              {step.text}
            </Text>
          )}
        </View>
        {step.started ? (
          <View style={styles.end}>
            <NativeSymbol
              ios="checkmark"
              android="checkmark"
              size={13}
              color={tokens.mutedForeground}
            />
            <Text style={[typeScale.caption, { color: tokens.mutedForeground }]}>{t`Started`}</Text>
          </View>
        ) : target ? (
          <View style={styles.end}>
            <NativeActionButton
              accessibilityLabel={editing ? t`Cancel` : t`Edit`}
              icon={
                editing
                  ? { ios: "xmark", android: "close" }
                  : { ios: "pencil", android: "pencil-outline" }
              }
              prominence="quiet"
              fill={false}
              style={styles.icon}
              disabled={start.pending}
              onPress={() => setDraft(editing ? undefined : step.text)}
            />
            <NativeActionButton
              label={t`Start`}
              prominence="secondary"
              size="compact"
              fill={false}
              busy={start.pending}
              disabled={!text}
              onPress={() => start.run({ target, text })}
            />
          </View>
        ) : null}
      </View>
      {start.error ? (
        <Text
          accessibilityRole="alert"
          style={[typeScale.caption, { color: tokens.destructive, paddingBottom: 10 }]}
        >
          {errorText(start.error)}
        </Text>
      ) : null}
    </>
  );
}
