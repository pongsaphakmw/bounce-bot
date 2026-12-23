import type { RoutineAccountWarning } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import type { useRouter } from "expo-router";
import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { useSpaceChanges } from "../api/roster-signals";
import { queryClient, rpcQuery } from "../query/query";

const NO_WARNINGS: RoutineAccountWarning[] = [];

/** Accounts that need a new sign-in while active routines wait on them. */
export function useRoutineAccountWarnings(enabled = true): RoutineAccountWarning[] {
  const { data, refetch } = useQuery(
    { ...rpcQuery("routines/accountWarnings"), enabled },
    queryClient,
  );
  const reload = useCallback(() => {
    if (enabled) void refetch();
  }, [enabled, refetch]);
  // Coming back from a sign-in screen is when a warning is most likely gone.
  useFocusEffect(reload);
  useSpaceChanges("runs", reload, enabled);
  useSpaceChanges("routines", reload, enabled);
  return data?.warnings ?? NO_WARNINGS;
}

/** The screen that signs this account in again. */
export function openAccountSignIn(
  router: ReturnType<typeof useRouter>,
  warning: RoutineAccountWarning,
): void {
  if (warning.connectorId) {
    router.push("/integrations");
  } else if (warning.kind === "app") {
    router.push({ pathname: "/mcp-server", params: { id: warning.accountId } });
  } else {
    router.push("/models");
  }
}
