import { ClientError } from "@rakazo/core";

/** A change the calendar it names cannot make yet. */
export class CalendarUnsupportedError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message, "calendar_unsupported");
    this.name = "CalendarUnsupportedError";
  }
}

/**
 * A connected calendar's server refused or failed a change. The message is ours, never the
 * server's. Only `calendar_unavailable` is worth trying again as is: after
 * `calendar_write_uncertain` the change may already be there.
 */
export class ConnectedCalendarError extends ClientError {
  constructor(
    kind: "BAD_REQUEST" | "FORBIDDEN" | "SERVICE_UNAVAILABLE",
    code:
      | "calendar_access_refused"
      | "calendar_read_only"
      | "calendar_invalid_change"
      | "calendar_write_uncertain"
      | "calendar_unavailable",
    message: string,
  ) {
    super(kind, message, code);
    this.name = "ConnectedCalendarError";
  }
}
