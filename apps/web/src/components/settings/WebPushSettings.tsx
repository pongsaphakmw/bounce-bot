import { Trans, useLingui } from "@lingui/react/macro";
import {
  turnOffWebPush,
  turnOnWebPush,
  webPushOn,
  webPushOwner,
  webPushSupport,
} from "../../lib/platform/web-push";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { SettingsGroup, SettingsRow, SettingsSwitchRow } from "./SettingsRows";

/** Notifications in this browser while the app is closed. */
export function WebPushSettings() {
  const { t } = useLingui();
  const userId = useQueryUserId();
  webPushOwner.use();
  const save = useSave<boolean>({
    save: async (on, rpc) => {
      if (!on) await turnOffWebPush(rpc);
      else if (userId) await turnOnWebPush(rpc, userId);
    },
    failed: t`Could not update notifications`,
  });
  const support = webPushSupport();
  if (support === "none" || !userId) return null;
  const label = <Trans>Notify me when the app is closed</Trans>;
  const blocked = support === "ready" && Notification.permission === "denied";
  return (
    <SettingsGroup title={<Trans>Notifications</Trans>} data-testid="web-push-settings">
      {support === "home-screen" ? (
        <SettingsRow
          label={label}
          description={<Trans>Add this app to your Home Screen first.</Trans>}
        />
      ) : (
        <SettingsSwitchRow
          label={label}
          description={blocked ? <Trans>Blocked in your browser settings.</Trans> : undefined}
          checked={save.pending ? Boolean(save.input) : webPushOn(userId)}
          disabled={blocked || save.pending}
          onCheckedChange={(on) => save.run(on)}
        />
      )}
    </SettingsGroup>
  );
}
