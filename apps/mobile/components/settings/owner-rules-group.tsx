import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { Text } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { SettingsGroup, SettingsRow } from "./settings-group";

/**
 * What the bots of one Space learned from this person's corrections: each rule with the bot it
 * binds and the words it came from. Account settings show the open Space's. Hidden while empty.
 */
export function OwnerRulesGroup({
  target,
  unused,
}: {
  target: SettingsTarget;
  /** The approval mode asks about nothing, so no action is held against these. */
  unused: boolean;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const spaceId = target.scope === "space" ? target.spaceId : undefined;
  const read = rpcQuery("ownerRules/list", {}, spaceId);
  const { data: rules = [], error, refetch } = useQuery(read, queryClient);
  useFocusEffect(
    useCallback(() => {
      void refetch();
    }, [refetch]),
  );
  const removal = useSave({
    target: target.scope === "space" ? target : undefined,
    save: async (id: string, send) => {
      // A read that started before a save never shows what it replaced.
      await queryClient.cancelQueries({ queryKey: read.queryKey });
      await send("ownerRules/remove", { id });
      queryClient.setQueryData(read.queryKey, (current) =>
        current?.filter((rule) => rule.id !== id),
      );
    },
  });
  // A server from before these rules has no such list, which is not a failure to report.
  const loadError = (error as { status?: number } | null)?.status === 404 ? null : error;
  const failure = removal.error
    ? errorText(removal.error, t`Could not save that preference`)
    : loadError
      ? errorText(loadError, t`Something went wrong. Try again.`)
      : null;
  return (
    <>
      {failure ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive, fontSize: 14 }}>
          {failure}
        </Text>
      ) : null}
      <SettingsGroup label={t`Learned from your messages`}>
        {rules.map(({ id, rule, botName, words }) => (
          <MenuView
            key={id}
            actions={[
              {
                id: "remove",
                title: t`Remove`,
                image: "trash",
                attributes: { destructive: true },
              },
            ]}
            colorScheme={colorScheme}
            onPressAction={() => removal.run(id)}
            title={rule}
          >
            <SettingsRow
              accessible
              accessibilityRole="button"
              dimmed={removal.pending || unused}
              title={rule}
              detail={t`“${words}”`}
              value={botName}
            />
          </MenuView>
        ))}
      </SettingsGroup>
    </>
  );
}
