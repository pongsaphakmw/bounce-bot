import { i18n } from "@lingui/core";
import type { ApprovalOutcomeAction } from "@rakazo/contracts";
import { localTimezone } from "@rakazo/core";
import { beforeAll, expect, it } from "vitest";
import {
  approvalOutcomeLabel,
  approvalOutcomeNote,
  approvalOutcomeTitle,
} from "./approval-outcome.js";

beforeAll(() => i18n.activate("en"));

const label = (action: ApprovalOutcomeAction, locale?: string) =>
  // The marks around a name are checked on their own below.
  approvalOutcomeLabel({ action }, locale)?.replace(/[\u2068\u2069]/g, "");

const people = ["a@b.test", "c@d.test", "e@f.test", "g@h.test", "i@j.test"];
const elsewhere = localTimezone() === "Asia/Bangkok" ? "Europe/Paris" : "Asia/Bangkok";

it("counts what is sent, and the names past the third", () => {
  expect(label({ kind: "send_email", to: people.slice(0, 1), count: 1 })).toBe(
    "Send an email to a@b.test",
  );
  expect(label({ kind: "send_email", to: people, count: 12 })).toBe(
    "Send 12 emails to a@b.test, c@d.test, e@f.test and 2 more",
  );
  expect(label({ kind: "send_message", app: "Slack", to: ["#1-team"], count: 2 })).toBe(
    "Send 2 messages to #1-team in Slack",
  );
});

it("reads a time as its own zone's clock, naming the zone only where it isn't the reader's", () => {
  const at = (timeZone: string, end?: string) =>
    label({
      kind: "create_event",
      title: "Review",
      when: { start: "2027-01-08T15:00", timeZone, end },
    });
  expect(at(localTimezone())).toBe("Create the event “Review” on Fri, Jan 8, 2027, 3:00 PM");
  expect(at(elsewhere, "2027-01-09T01:00")).toMatch(
    /Fri, Jan 8, 2027, 3:00 PM – Sat, Jan 9, 2027, 1:00 AM \(.+ time\)$/,
  );
  const holiday = {
    kind: "create_event",
    title: "Holiday",
    when: { start: "2027-01-08" },
  } as const;
  expect(label(holiday)).toBe("Create the event “Holiday” on Fri, Jan 8, 2027");
  expect(label(holiday, "th-TH")).toContain("2570");
});

it("keeps a name in the other writing direction from reordering the line", () => {
  expect(approvalOutcomeTitle({ action: { kind: "create_note", title: "קניות" } })).toBe(
    "Create the note “\u2068קניות\u2069”?",
  );
});

it("warns only of what can't be undone, and names the tool otherwise", () => {
  const action = { kind: "delete_email", count: 1 } as const;
  expect(approvalOutcomeNote({ action, permanent: true })).toBe("This can't be undone.");
  expect(approvalOutcomeNote({ action, tool: "Mail delete" })).toBe("Mail delete");
  expect(approvalOutcomeNote({ action })).toBeUndefined();
});

it("says nothing for a kind from a newer server", () => {
  const action = { kind: "rename_page", title: "Packing" } as unknown as ApprovalOutcomeAction;
  expect(approvalOutcomeTitle({ action })).toBeUndefined();
});
