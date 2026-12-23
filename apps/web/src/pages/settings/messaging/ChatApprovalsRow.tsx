import { Trans } from "@lingui/react/macro";
import type { MessagingStatus } from "@rakazo/contracts";
import { SettingsSwitchRow } from "../../../components/settings/SettingsRows";
import { providerLabel } from "../../../lib/integrations/messaging";

/** Lets a linked account answer approvals from its own chat, where the chat app can show them. */
export function ChatApprovalsRow({
  identity,
  onChange,
}: {
  identity: MessagingStatus["identities"][number];
  onChange: (enabled: boolean) => void;
}) {
  if (identity.approvals === undefined) return null;
  const app = providerLabel(identity.provider);
  return (
    <SettingsSwitchRow
      label={<Trans>Approve from {app}</Trans>}
      description={<Trans>Anyone who can open this chat account can approve.</Trans>}
      checked={identity.approvals}
      onCheckedChange={onChange}
      data-testid="messaging-approvals"
    />
  );
}
