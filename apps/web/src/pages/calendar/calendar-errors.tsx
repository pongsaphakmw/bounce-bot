import { Trans, useLingui } from "@lingui/react/macro";
import type { AppCalendarRef } from "@rakazo/contracts";
import { Button, toast } from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { useSpaceQueries } from "../../lib/query/query";
import { errorCode, errorText } from "../../lib/query/user-error";
import { useSourceSignIn } from "./use-source-sign-in";

/** A refused calendar write in a sentence, by its stable code; anything else as the app says it. */
export function useCalendarErrorText() {
  const { t } = useLingui();
  return (error: Error): string => {
    switch (errorCode(error)) {
      case "calendar_access_refused":
        return t`Sign in again to change this calendar.`;
      case "calendar_read_only":
        return t`This calendar can't be changed.`;
      case "calendar_write_uncertain":
        return t`The change may not have saved. Check your calendar before trying again.`;
      case "calendar_unavailable":
        return t`Can't reach the calendar right now. Try again.`;
      case "calendar_unsupported":
        return t`This calendar can't make that change.`;
      case "calendar_invalid_change":
        return t`The calendar didn't accept these details.`;
      case "NOT_FOUND":
        return t`This event no longer exists.`;
      default:
        return errorText(error);
    }
  };
}

/** A write whose outcome is unknown may have landed, so it is not offered again as it was. */
export function mayHaveSaved(error: Error | null): boolean {
  return errorCode(error) === "calendar_write_uncertain";
}

/**
 * What a failed write does beyond showing itself: one that may have landed re-reads the events,
 * and one whose event or source is gone also closes the dialog.
 */
export function useWriteFailed(onClose: () => void) {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const text = useCalendarErrorText();
  return (error: Error) => {
    const gone = errorCode(error) === "NOT_FOUND";
    if (gone || mayHaveSaved(error))
      void queryClient.invalidateQueries({ queryKey: queries.calendar.events.key() });
    if (gone) {
      toast.error(text(error));
      onClose();
    }
  };
}

/** A failed write under its dialog, with a way to sign in again when the calendar asks for it. */
export function WriteError({
  error,
  calendar,
  onSignedIn,
}: {
  error: Error;
  calendar: AppCalendarRef | undefined;
  onSignedIn: () => void;
}) {
  const text = useCalendarErrorText();
  const signIn = useSourceSignIn(onSignedIn);
  const connectorId =
    calendar?.source === "connector" && errorCode(error) === "calendar_access_refused"
      ? calendar.connectorId
      : null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body text-destructive"
    >
      <span>{text(error)}</span>
      {connectorId ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={signIn.pending}
          onClick={() => signIn.run(connectorId)}
        >
          <Trans>Sign in</Trans>
        </Button>
      ) : null}
      {signIn.error ? <span>{errorText(signIn.error)}</span> : null}
    </div>
  );
}
