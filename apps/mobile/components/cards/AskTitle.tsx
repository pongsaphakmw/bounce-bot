import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { approvalMenuAnswers, isApprovalAskBlock } from "@rakazo/core";
import { approvalOutcomeNote, approvalOutcomeTitle } from "@rakazo/i18n/approval-outcome";
import { routineApprovalActionLabel } from "@rakazo/i18n/routine-approval";
import { bestEffort } from "@rakazo/logging/best-effort";
import { typeScale } from "@rakazo/ui-tokens";
import { useRouter } from "expo-router";
import type { TextProps } from "react-native";
import { Alert, Text, View } from "react-native";
import { selectedSpaceId } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { askActionLabel } from "../../lib/cards/ask-action-label";
import { plainAskTitle } from "../../lib/cards/ask-title";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";
import { NativeSymbol } from "../native/native-symbol";

const APPROVAL_SETTINGS = "approval-settings";

/** The card's answers save to the Space's own approvals when it keeps its own. */
async function openApprovalSettings(router: ReturnType<typeof useRouter>) {
  const spaceId = selectedSpaceId();
  const overrides = await bestEffort(
    "read the Space's own settings",
    queryClient.fetchQuery(rpcQuery("spaceSettings/overrides")),
  );
  router.push({
    pathname: "/approvals",
    params: spaceId && overrides?.includes("confirmations") ? { spaceId } : {},
  });
}

/**
 * An ask card's title: what an approval does, where the card says so, with a quieter line under
 * it. A pending approval has a menu beside it with the answers wider than its
 * buttons (approvalMenuAnswers) and the approval settings.
 */
export function AskTitle({
  block,
  muted,
  textProps,
  onAnswer,
}: {
  block: Extract<MessageBlock, { kind: "ask" }>;
  muted: boolean;
  textProps: TextProps;
  /** Given while the viewer can answer the card. */
  onAnswer?: (answer: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const dateLocale = useDateLocale();
  const menu =
    onAnswer &&
    block.status !== "answered" &&
    !block.instructionUpdate &&
    isApprovalAskBlock(block);
  const outcome = approvalOutcomeTitle(block.outcome, dateLocale);
  const note = outcome && approvalOutcomeNote(block.outcome);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 4 }}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text
          {...textProps}
          style={{
            color: muted ? tokens.mutedForeground : tokens.foreground,
            ...typeScale.cardTitle,
          }}
        >
          {block.instructionUpdate
            ? t`Update instructions?`
            : (outcome ?? plainAskTitle(block.text ?? ""))}
        </Text>
        {note ? (
          <Text style={{ color: tokens.mutedForeground, ...typeScale.secondary }}>{note}</Text>
        ) : null}
      </View>
      {menu ? <ApprovalMenu block={block} onAnswer={onAnswer} /> : null}
    </View>
  );
}

function ApprovalMenu({
  block,
  onAnswer,
}: {
  block: Extract<MessageBlock, { kind: "ask" }>;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const appearance = useResolvedAppearance();
  const tokens = useMobileTokens();
  const items = [
    ...approvalMenuAnswers(block).map((id) => ({
      id,
      title:
        (block.routineUpdate && routineApprovalActionLabel(id)) ||
        askActionLabel(
          { id, label: block.actions?.find((action) => action.id === id)?.label ?? "" },
          { approval: true, site: block.site },
        ),
    })),
    { id: APPROVAL_SETTINGS, title: t`Approval settings…` },
  ];
  return (
    <MenuView
      actions={items}
      colorScheme={appearance}
      onPressAction={({ nativeEvent }) =>
        nativeEvent.event === APPROVAL_SETTINGS
          ? void openApprovalSettings(router)
          : onAnswer(nativeEvent.event).catch((error: unknown) =>
              Alert.alert(t`Could not submit answer`, errorText(error, t`Please try again.`)),
            )
      }
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={t`More approval options`}
        style={{
          alignItems: "center",
          justifyContent: "center",
          minWidth: 44,
          minHeight: 44,
          marginTop: -11,
          marginEnd: -12,
        }}
      >
        <NativeSymbol
          ios="ellipsis"
          android="ellipsis-horizontal"
          size={20}
          color={tokens.foreground}
        />
      </View>
    </MenuView>
  );
}
