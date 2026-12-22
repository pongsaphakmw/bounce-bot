import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { canRedoSkippedStep } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { useContext } from "react";
import { Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { RedoSkippedContext } from "../../lib/thread/redo-skipped";
import { useThreadReadOnly } from "../../lib/thread/thread-read-only";
import { NativeActionButton } from "../native/native-action-button";

/** Does the step an expired approval skipped. It starts a new turn, which asks again. */
export function RedoSkippedAction({
  block,
  messageId,
  inRow = false,
}: {
  block: Extract<MessageBlock, { kind: "ask" }>;
  messageId: string;
  /** In a one-line settled row, where a full-width button would outweigh the row. */
  inRow?: boolean;
}) {
  const chat = useContext(RedoSkippedContext);
  const readOnly = useThreadReadOnly();
  if (!chat || readOnly || !canRedoSkippedStep(block, chat.userId)) return null;
  return <RedoButton target={chat.target} messageId={messageId} inRow={inRow} />;
}

function RedoButton({
  target,
  messageId,
  inRow,
}: {
  target: NonNullable<React.ContextType<typeof RedoSkippedContext>>["target"];
  messageId: string;
  inRow: boolean;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const label = t`Do it now`;
  const redo = useSave({
    save: (_: null, send) => send("threads/redoSkipped", { ...target, messageId, text: label }),
  });
  return (
    <View style={{ alignItems: inRow ? "flex-start" : "stretch", gap: 4, marginTop: 4 }}>
      <NativeActionButton
        label={label}
        prominence="secondary"
        fill={!inRow}
        size={inRow ? "compact" : "default"}
        busy={redo.pending}
        onPress={() => redo.run(null)}
      />
      {redo.error ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive, ...typeScale.caption }}>
          {errorText(redo.error)}
        </Text>
      ) : null}
    </View>
  );
}
