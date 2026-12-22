import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import type { StyleProp, TextStyle } from "react-native";
import { Text } from "react-native";
import { useMobileTokens } from "../../lib/native/native";

/** What reading an approved app write back showed, beside the status of its row or card. */
export function WriteCheckWord({
  check,
  style,
}: Pick<Extract<MessageBlock, { kind: "ask" }>, "check"> & { style: StyleProp<TextStyle> }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  if (!check) return null;
  return (
    <Text style={[style, check === "not_found" && { color: tokens.warning }]}>
      {check === "found"
        ? t({
            message: "Checked",
            comment:
              "After an approved app action: the sent email or new event was looked up and is there",
          })
        : t({
            message: "Not found there",
            comment:
              "After an approved app action: the sent email or new event was looked up and is missing",
          })}
    </Text>
  );
}
