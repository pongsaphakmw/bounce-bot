import { Trans, useLingui } from "@lingui/react/macro";
import { writeSaved } from "@rakazo/core/query";
import { Button } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";
import { SettingsGroup, SettingsRow } from "./SettingsRows";

/**
 * What the bots of one Space learned from this person's corrections: each rule with the bot it
 * binds and the words it came from. Shown only once there is one.
 */
export function OwnerRulesSettings({
  spaceId,
  unused,
}: {
  spaceId: string | null | undefined;
  /** The approval mode asks about nothing, so no action is held against these. */
  unused: boolean;
}) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const list = useSpaceQueries(spaceId).ownerRules.list;
  const { data: rules = [], error } = useQuery(list.queryOptions());
  const removal = useSave({
    spaceId,
    save: (id: string, rpc) => rpc.ownerRules.remove({ id }),
    onSaved: (_, id) =>
      writeSaved(queryClient, list.queryKey(), (current) =>
        (current ?? []).filter((rule) => rule.id !== id),
      ),
    failed: t`Could not remove rule`,
  });

  if (error)
    return <Notice tone="error">{errorText(error, t`Could not load approval rules`)}</Notice>;
  if (rules.length === 0) return null;
  return (
    <div data-unused={unused || undefined} className={unused ? "opacity-50" : undefined}>
      <SettingsGroup title={<Trans>Learned from your messages</Trans>} data-testid="owner-rules">
        {rules.map(({ id, rule, botName, words }) => (
          <SettingsRow
            key={id}
            label={
              <span dir="auto" className="break-words">
                {rule}
              </span>
            }
            description={
              <>
                <span className="me-2 font-medium">{botName}</span>
                <q dir="auto" className="break-words">
                  {words}
                </q>
              </>
            }
            control={
              <Button
                variant="destructive-ghost"
                size="icon"
                aria-label={t`Remove ${rule}`}
                disabled={removal.pending}
                onClick={() => removal.run(id)}
              >
                <Trash2 />
              </Button>
            }
          />
        ))}
      </SettingsGroup>
    </div>
  );
}
