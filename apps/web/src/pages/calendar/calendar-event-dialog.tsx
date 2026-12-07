import { Trans, useLingui } from "@lingui/react/macro";
import type { AppCalendarEvent } from "@rakazo/contracts";
import {
  CALENDAR_LOCATION_MAX_LENGTH,
  CALENDAR_NOTES_MAX_LENGTH,
  CALENDAR_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  SwitchField,
  Textarea,
} from "@rakazo/ui-web";
import { useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { EventForm } from "./calendar-draft";
import { eventChanges, eventDraft, eventForm, formTiming, moveStart } from "./calendar-draft";
import { mayHaveSaved, useWriteFailed, WriteError } from "./calendar-errors";
import { calendarKey } from "./calendar-prefs";
import type { CalendarEntry } from "./use-calendar-data";

export type EventDialogTarget =
  | { kind: "new"; form: EventForm }
  | { kind: "edit"; event: AppCalendarEvent };

/**
 * Creates or edits one event. Times are read in the page's zone; an edited timed event keeps its
 * own zone. A new event's nonce lives as long as the dialog, so a retried save is not a second event.
 */
export function EventDialog({
  target,
  calendars,
  calendarLabel,
  zone,
  returnFocus,
  onClose,
}: {
  target: EventDialogTarget;
  calendars: readonly CalendarEntry[];
  calendarLabel: (entry: CalendarEntry) => string;
  zone: string;
  returnFocus: HTMLElement | null;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const queries = useSpaceQueries();
  const writeFailed = useWriteFailed(onClose);
  const editing = target.kind === "edit" ? target.event : null;
  const [opened] = useState(() =>
    target.kind === "edit" ? eventForm(target.event, zone) : target.form,
  );
  const [form, setForm] = useState(opened);
  const [nonce] = useState(() => crypto.randomUUID());
  const editingKey = editing ? calendarKey(editing.ref.calendar) : null;
  const choices = calendars.filter(
    (calendar) => calendar.writable !== false || calendar.key === editingKey,
  );
  const [chosenKey, choose] = useState(() => editingKey ?? choices[0]?.key ?? null);
  const chosen = choices.find((calendar) => calendar.key === chosenKey);
  const eventZone = editing && !editing.timing.allDay ? editing.timing.timeZone : zone;
  const timing = formTiming(form, zone, eventZone);
  const changes = editing && timing ? eventChanges(opened, form, timing) : {};
  const filled =
    form.startDay !== "" && form.endDay !== "" && (form.allDay || (form.startTime && form.endTime));
  const endInvalid = Boolean(filled) && timing === null;
  const ready =
    form.title.trim() !== "" &&
    timing !== null &&
    (editing ? Object.keys(changes).length > 0 : chosen !== undefined);
  const saving = useSave({
    save: async (_input, rpc) => {
      if (!timing) return;
      if (editing) await rpc.calendar.updateEvent({ ref: editing.ref, scope: "this", changes });
      else if (chosen)
        await rpc.calendar.createEvent({
          calendar: chosen.ref,
          event: eventDraft(form, timing),
          clientNonce: nonce,
        });
    },
    stale: [queries.calendar.events.key()],
    closesScreen: true,
    onSaved: () => onClose(),
    onFailed: writeFailed,
  });
  const change = (next: EventForm) => {
    saving.reset();
    setForm(next);
  };
  const busy = saving.pending;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90vh] overflow-y-auto"
        finalFocus={returnFocus ? () => returnFocus : true}
      >
        <DialogHeader>
          <DialogTitle>{editing ? t`Edit event` : t`New event`}</DialogTitle>
          {editing?.occurrence ? (
            <DialogDescription>
              <Trans>Only this event in the series changes.</Trans>
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (ready && !busy && !mayHaveSaved(saving.error)) saving.run();
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`${id}-title`}>
                <Trans>Title</Trans>
              </FieldLabel>
              <Input
                id={`${id}-title`}
                value={form.title}
                onChange={(event) => change({ ...form, title: event.target.value })}
                maxLength={CALENDAR_TITLE_MAX_LENGTH}
                disabled={busy}
                required
              />
            </Field>
            <SwitchField
              label={t`All day`}
              checked={form.allDay}
              disabled={busy}
              onCheckedChange={(allDay) => change({ ...form, allDay })}
            />
            <Field>
              <FieldLabel htmlFor={`${id}-start`}>
                <Trans>Starts</Trans>
              </FieldLabel>
              <div className="flex gap-2">
                <Input
                  id={`${id}-start`}
                  type="date"
                  className="min-w-0 flex-1"
                  value={form.startDay}
                  disabled={busy}
                  onChange={(event) => change(moveStart(form, event.target.value, form.startTime))}
                />
                {form.allDay ? null : (
                  <Input
                    type="time"
                    aria-label={t`Start time`}
                    className="w-32"
                    value={form.startTime}
                    disabled={busy}
                    onChange={(event) => change(moveStart(form, form.startDay, event.target.value))}
                  />
                )}
              </div>
            </Field>
            <Field data-invalid={endInvalid || undefined}>
              <FieldLabel htmlFor={`${id}-end`}>
                <Trans>Ends</Trans>
              </FieldLabel>
              <div className="flex gap-2">
                <Input
                  id={`${id}-end`}
                  type="date"
                  className="min-w-0 flex-1"
                  value={form.endDay}
                  disabled={busy}
                  aria-invalid={endInvalid || undefined}
                  onChange={(event) => change({ ...form, endDay: event.target.value })}
                />
                {form.allDay ? null : (
                  <Input
                    type="time"
                    aria-label={t`End time`}
                    className="w-32"
                    value={form.endTime}
                    disabled={busy}
                    aria-invalid={endInvalid || undefined}
                    onChange={(event) => change({ ...form, endTime: event.target.value })}
                  />
                )}
              </div>
              {endInvalid ? (
                <FieldError>
                  <Trans>The end must be after the start.</Trans>
                </FieldError>
              ) : null}
            </Field>
            {choices.length > 1 ? (
              <Field>
                <FieldLabel htmlFor={`${id}-calendar`}>
                  <Trans>Calendar</Trans>
                </FieldLabel>
                <OptionSelect
                  id={`${id}-calendar`}
                  value={chosenKey}
                  disabled={busy || editing !== null}
                  onValueChange={choose}
                  options={choices.map((calendar) => ({
                    value: calendar.key,
                    label: calendarLabel(calendar),
                  }))}
                />
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor={`${id}-location`}>
                <Trans>Location</Trans>
              </FieldLabel>
              <Input
                id={`${id}-location`}
                value={form.location}
                maxLength={CALENDAR_LOCATION_MAX_LENGTH}
                disabled={busy}
                onChange={(event) => change({ ...form, location: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-notes`}>
                <Trans>Notes</Trans>
              </FieldLabel>
              <Textarea
                id={`${id}-notes`}
                value={form.notes}
                maxLength={CALENDAR_NOTES_MAX_LENGTH}
                disabled={busy}
                onChange={(event) => change({ ...form, notes: event.target.value })}
              />
            </Field>
            {saving.error ? (
              <WriteError
                error={saving.error}
                calendar={editing?.ref.calendar ?? chosen?.ref}
                onSignedIn={saving.reset}
              />
            ) : null}
            <div className="flex justify-end">
              {/* After an unknown outcome, saving again waits for a change: the first may have landed. */}
              <Button type="submit" disabled={!ready || busy || mayHaveSaved(saving.error)}>
                <Trans>Save</Trans>
              </Button>
            </div>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}
