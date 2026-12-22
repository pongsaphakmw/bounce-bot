import { useLingui } from "@lingui/react/macro";
import { SettingsGroup } from "../settings/settings-group";
import { SpendLimitRow } from "../settings/spend-limit-row";

/** The most one run of the bot may spend, saved as soon as it is entered. */
export function BotRunLimit({
  limit,
  disabled,
}: {
  limit: { value: number | null; set: (cents: number | null) => void };
  disabled: boolean;
}) {
  const { t } = useLingui();
  return (
    <SettingsGroup>
      <SpendLimitRow
        cents={limit.value}
        unset={t`No limit`}
        disabled={disabled}
        onChange={limit.set}
      />
    </SettingsGroup>
  );
}
