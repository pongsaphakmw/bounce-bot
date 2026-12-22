import { useLingui } from "@lingui/react/macro";
import { parseSpendLimit, spendLimitText } from "@rakazo/contracts";
import { Alert } from "react-native";
import { useTextEditDialog } from "../bots/profile-edit-dialog";
import { SettingsRow } from "./settings-group";

/** The most one run may spend, in dollars. A blank amount means no limit of its own. */
export function SpendLimitRow({
  cents,
  unset,
  disabled,
  onChange,
}: {
  cents: number | null | undefined;
  /** What applies while there is none. */
  unset: string;
  disabled?: boolean;
  onChange: (cents: number | null) => void;
}) {
  const { t } = useLingui();
  const title = t`Spending limit per run`;
  const edit = useTextEditDialog(title, 12, { hint: "USD", keyboardType: "decimal-pad" });
  return (
    <>
      <SettingsRow
        accessibilityRole="button"
        title={title}
        value={cents == null ? unset : `$${spendLimitText(cents)}`}
        disabled={disabled}
        onPress={() =>
          edit.ask(spendLimitText(cents), (text) => {
            const next = parseSpendLimit(text);
            if (next === undefined)
              Alert.alert(t`Enter a USD amount with up to two decimal places.`);
            else if (next !== (cents ?? null)) onChange(next);
          })
        }
      />
      {edit.dialog}
    </>
  );
}
