import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Checkbox, Spinner } from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useId } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import type { CalendarEntry, CalendarSourceView } from "./use-calendar-data";
import { useSourceSignIn } from "./use-source-sign-in";

/** Each calendar with a box to show or hide its events, grouped by where it comes from. */
export function CalendarList({
  sources,
  calendarLabel,
  isVisible,
  choose,
  onConnect,
}: {
  sources: readonly CalendarSourceView[];
  calendarLabel: (entry: CalendarEntry) => string;
  isVisible: (entry: CalendarEntry) => boolean;
  choose: (key: string, visible: boolean) => void;
  onConnect: () => void;
}) {
  const connected = sources.some((source) => source.source === "connector");
  return (
    <div className="flex flex-col gap-4" data-testid="calendar-list">
      {/* A source with no calendars yet has nothing to toggle; its notice above says why. */}
      {sources
        .filter(
          (source) =>
            source.source === "own" || source.calendars.length > 0 || source.status === "checking",
        )
        .map((source) => (
          <div key={source.key} className="flex flex-col gap-1">
            {source.source === "connector" ? (
              <p className="flex items-center gap-1.5 px-1 text-label text-muted-foreground">
                <span className="truncate" dir="auto">
                  {source.name}
                </span>
                {source.status === "checking" ? <Spinner className="size-3" /> : null}
              </p>
            ) : null}
            {source.calendars.map((calendar) => (
              <CalendarToggle
                key={calendar.key}
                label={calendarLabel(calendar)}
                checked={isVisible(calendar)}
                onChange={(visible) => choose(calendar.key, visible)}
              />
            ))}
          </div>
        ))}
      {connected ? null : (
        <Button
          variant="ghost"
          size="sm"
          className="justify-start self-start text-muted-foreground"
          onClick={onConnect}
        >
          <Plus />
          <Trans>Connect a calendar</Trans>
        </Button>
      )}
    </div>
  );
}

function CalendarToggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2 rounded-md px-1 py-1">
      <Checkbox id={id} checked={checked} onCheckedChange={onChange} />
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer truncate text-body" dir="auto">
        {label}
      </label>
    </div>
  );
}

/**
 * A quiet line for each connected source that needs something: signing in again, another try,
 * or a note that it sent fewer events than it holds. Its other calendars stay on screen.
 */
export function SourceBanners({ sources }: { sources: readonly CalendarSourceView[] }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const sourcesKey = queries.calendar.sources.queryKey({ input: {} });
  // A refreshed list is the plain read's answer too, so the page shows it without asking again.
  const retry = useSave({
    save: async (_input, rpc) =>
      queryClient.setQueryData(sourcesKey, await rpc.calendar.sources({ refresh: true })),
    stale: [queries.calendar.events.key()],
  });
  const signIn = useSourceSignIn();
  type Notice = { key: string; text: string; error: Error | null; action: ReactNode };
  const notices = sources.flatMap((source): Notice[] => {
    if (source.source !== "connector") return [];
    if (source.status === "needs_sign_in") {
      const failed = signIn.error && signIn.input === source.connectorId ? signIn.error : null;
      return [
        {
          key: source.key,
          text: t`${source.name} is signed out.`,
          error: failed,
          action: (
            <Button
              variant="secondary"
              size="sm"
              disabled={signIn.pending}
              onClick={() => signIn.run(source.connectorId)}
            >
              <Trans>Sign in</Trans>
            </Button>
          ),
        },
      ];
    }
    if (source.status === "not_working") {
      return [
        {
          key: source.key,
          text: t`Can't reach ${source.name}.`,
          error: retry.error,
          action: (
            <Button
              variant="secondary"
              size="sm"
              disabled={retry.pending}
              onClick={() => retry.run()}
            >
              <Trans>Try again</Trans>
            </Button>
          ),
        },
      ];
    }
    if (source.truncated) {
      return [
        {
          key: source.key,
          text: t`Some events from ${source.name} aren't shown.`,
          error: null,
          action: null,
        },
      ];
    }
    return [];
  });
  if (notices.length === 0) return null;
  return (
    <div className="flex flex-col border-b" data-testid="calendar-source-notices">
      {notices.map((notice) => (
        <div
          key={notice.key}
          role="status"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-body text-muted-foreground"
        >
          <span className="min-w-0" dir="auto">
            {notice.text}
          </span>
          {notice.action}
          {notice.error ? (
            <span role="alert" className="text-destructive">
              {errorText(notice.error)}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
