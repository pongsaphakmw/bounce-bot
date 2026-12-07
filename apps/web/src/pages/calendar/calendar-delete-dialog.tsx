import { Trans, useLingui } from "@lingui/react/macro";
import type { AppCalendarEvent } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@rakazo/ui-web";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { mayHaveSaved, useWriteFailed, WriteError } from "./calendar-errors";
import { useEventTitle } from "./calendar-event";

/**
 * Confirms a delete. An event in a series removes only itself, unless its calendar can remove
 * the whole series, and then the person chooses.
 */
export function DeleteEventDialog({
  event,
  removesSeries,
  returnFocus,
  onClose,
}: {
  event: AppCalendarEvent;
  removesSeries: boolean;
  returnFocus: HTMLElement | null;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const title = useEventTitle()(event);
  const queries = useSpaceQueries();
  const writeFailed = useWriteFailed(onClose);
  const { occurrence } = event;
  const removing = useSave({
    // A whole series is named by its own id; one event in it is named exactly as it was read.
    save: (scope: "this" | "series", rpc) =>
      rpc.calendar.removeEvent(
        scope === "series" && occurrence
          ? { ref: { calendar: event.ref.calendar, eventId: occurrence.seriesId }, scope }
          : { ref: event.ref, scope: "this" },
      ),
    stale: [queries.calendar.events.key()],
    closesScreen: true,
    onSaved: () => onClose(),
    onFailed: writeFailed,
  });
  const series = occurrence !== undefined;
  const busy = removing.pending;
  // After an unknown outcome the delete is not offered again: it may already have happened.
  const held = busy || mayHaveSaved(removing.error);
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogContent finalFocus={returnFocus ? () => returnFocus : true}>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">{t`Delete “${title}”?`}</AlertDialogTitle>
          {series && !removesSeries ? (
            <AlertDialogDescription>
              <Trans>Other events in the series stay.</Trans>
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {removing.error ? (
          <WriteError
            error={removing.error}
            calendar={event.ref.calendar}
            onSignedIn={removing.reset}
          />
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
          {series && removesSeries ? (
            <>
              <AlertDialogAction
                variant="secondary"
                disabled={held}
                onClick={() => removing.run("this")}
              >
                <Trans>This event</Trans>
              </AlertDialogAction>
              <AlertDialogAction
                variant="destructive"
                disabled={held}
                onClick={() => removing.run("series")}
              >
                <Trans>All events</Trans>
              </AlertDialogAction>
            </>
          ) : (
            <AlertDialogAction
              variant="destructive"
              disabled={held}
              onClick={() => removing.run("this")}
            >
              <Trans>Delete</Trans>
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
