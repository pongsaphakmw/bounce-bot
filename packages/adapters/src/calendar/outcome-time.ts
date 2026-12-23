import type { ApprovalOutcomeTime } from "@rakazo/contracts";
import { addDays } from "@rakazo/core";

const DAY = "2026-01-01".length;
const MINUTE = "2026-01-01T09:00".length;

/**
 * When an event is, for its approval card. The times are wall-clock ones in `timeZone`, and an
 * all-day event ends the day after its last. Undefined for an event that ends before it starts.
 */
export function eventOutcomeTime(event: {
  start: string;
  end: string;
  allDay: boolean;
  timeZone: string;
}): ApprovalOutcomeTime | undefined {
  const length = event.allDay ? DAY : MINUTE;
  const start = event.start.slice(0, length);
  const end = event.allDay ? addDays(event.end.slice(0, DAY), -1) : event.end.slice(0, MINUTE);
  if (event.allDay ? end < start : end <= start) return undefined;
  return {
    start,
    ...(end.slice(0, DAY) > start.slice(0, DAY) ? { end } : {}),
    ...(event.allDay ? {} : { timeZone: event.timeZone }),
  };
}
