import { Plural, Trans } from "@lingui/react/macro";
import type { RoutineAccountWarning } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { KeyRound, Plug } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useSpaceQueries } from "../../lib/query/query";
import { searchString, withShellOverlay } from "../shell/shell-overlay-url";

const NO_WARNINGS: RoutineAccountWarning[] = [];

/** Accounts that need a new sign-in while active routines wait on them. */
export function useRoutineAccountWarnings(): RoutineAccountWarning[] {
  const queries = useSpaceQueries();
  const read = useQuery(
    queries.routines.accountWarnings.queryOptions({ refetchOnWindowFocus: "always" }),
  );
  return read.data?.warnings ?? NO_WARNINGS;
}

/** Opens the settings that sign an account in again, over whatever is on screen. */
function useSignInAccount() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return (warning: RoutineAccountWarning) => {
    const next = withShellOverlay(
      params,
      warning.kind === "model"
        ? { kind: "settings", section: "models", spaceId: null, provider: warning.provider }
        : { kind: warning.connectorId ? "integrations" : "mcp" },
    );
    navigate({ search: searchString(next) }, { replace: true });
  };
}

/** One account in Activity's "Needs attention". */
export function AccountWarningRow({ warning }: { warning: RoutineAccountWarning }) {
  const signIn = useSignInAccount();
  const Icon = warning.kind === "app" ? Plug : KeyRound;
  return (
    <div
      data-testid="account-warning"
      className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2"
    >
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-muted">
        <Icon size={14} strokeWidth={1.8} className="text-warning" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-body font-medium text-foreground" dir="auto">
          {warning.name}
        </div>
        <div className="text-body-sm text-muted-foreground">
          <Plural
            value={warning.routineIds.length}
            one="# routine waiting"
            other="# routines waiting"
          />
          {warning.canRepair ? null : (
            <span className="block">
              <Trans>An organization admin can sign it in</Trans>
            </span>
          )}
        </div>
      </div>
      {warning.canRepair ? (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          className="shrink-0"
          aria-description={warning.name}
          onClick={() => signIn(warning)}
        >
          <Trans>Sign in again</Trans>
        </Button>
      ) : null}
    </div>
  );
}

/** The line a routine shows under its row while an account it waits on needs signing in. */
export function RoutineAccountLine({ warning }: { warning: RoutineAccountWarning }) {
  const signIn = useSignInAccount();
  const { name } = warning;
  return (
    <div
      data-testid="routine-account-warning"
      className="flex items-center gap-2 pe-2.5 ps-10.5 pb-1.5 text-body-sm text-warning"
    >
      {warning.canRepair ? (
        <>
          <span className="min-w-0 flex-1">
            <Trans>{name} needs a new sign-in</Trans>
          </span>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            className="shrink-0"
            aria-description={name}
            onClick={() => signIn(warning)}
          >
            <Trans>Sign in again</Trans>
          </Button>
        </>
      ) : (
        <span className="min-w-0 flex-1">
          <Trans>An organization admin needs to sign in {name} again</Trans>
        </span>
      )}
    </div>
  );
}
