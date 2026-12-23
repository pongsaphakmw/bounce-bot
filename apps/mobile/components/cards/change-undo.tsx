import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { useContext, useState } from "react";
import { Alert, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { RedoSkippedContext } from "../../lib/thread/redo-skipped";
import { NativeActionButton } from "../native/native-action-button";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/** Instructions or settings a bot changed from chat, or a rule it saved, which the user can undo. */
export function isUndoableChange(block: MessageBlock): boolean {
  return (
    block.kind === "ask" &&
    Boolean(block.instructionUpdate?.undoVersionId || block.settingsUpdate || block.savedRule)
  );
}

export function ChangeUndo({ block }: { block: AskBlock }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [restored, setRestored] = useState(false);
  const { instructionUpdate, settingsUpdate, savedRule } = block;
  const viewerId = useContext(RedoSkippedContext)?.userId;
  const undo = useSave({
    save: async (_, send) => {
      if (instructionUpdate?.undoVersionId)
        await send("bots/restoreInstructions", {
          botId: instructionUpdate.botId,
          versionId: instructionUpdate.undoVersionId,
          expectedInstructions: instructionUpdate.after,
          undo: true,
        });
      else if (settingsUpdate)
        await send("bots/update", {
          botId: settingsUpdate.botId,
          ...settingsUpdate.before,
          expectedSettings: settingsUpdate.after,
        });
      else if (savedRule) await send("ownerRules/remove", { id: savedRule.id });
    },
    onSaved: () => setRestored(true),
    onFailed: (error) => Alert.alert(errorText(error)),
  });
  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ color: tokens.foreground }}>
          {savedRule
            ? t`Rule saved`
            : instructionUpdate
              ? t`Instructions updated`
              : t`Settings updated`}
        </Text>
        {/* A rule is one person's, so others in the chat cannot take it back. */}
        {savedRule && savedRule.userId !== viewerId ? null : (
          <NativeActionButton
            label={!restored ? t`Undo` : savedRule ? t`Removed` : t`Restored`}
            prominence="plain"
            size="compact"
            disabled={undo.pending || restored}
            onPress={() => undo.run()}
          />
        )}
      </View>
      {savedRule ? (
        <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>
          {block.detail}
        </Text>
      ) : null}
    </View>
  );
}
