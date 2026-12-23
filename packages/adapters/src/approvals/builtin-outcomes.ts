import type { DescribeOutcome } from "@rakazo/adapter-kit";
import {
  BotEmailNameSchema,
  BotEmailRecipientSchema,
  BotSecretName,
  CalendarActions,
  FEEDBACK_KINDS,
  MailActions,
  NotesActions,
  SecretHttpRequest,
} from "@rakazo/contracts";
import { wallClock } from "@rakazo/core";
import * as z from "zod";
import { eventOutcomeTime } from "../calendar/outcome-time.js";
import { cloudAgentLaunchSchema } from "../cloud-agents/cloud-agent-tools.js";

const Any = z.unknown().optional();
const Recipients = z.union([
  BotEmailRecipientSchema.transform((address) => [address]),
  z.array(BotEmailRecipientSchema),
]);
// The tool's own schemas load the database, which this file must not: a browser fixture builds
// cards too. Strict, as a field added to the tool may name more recipients.
const SentEmail = z.strictObject({
  to: Recipients,
  cc: Recipients.default([]),
  subject: Any,
  text: Any,
  markdown: Any,
  inReplyTo: Any,
});
const DeletedEmails = z.strictObject({ ids: z.array(z.string().trim().min(1)) });
const Feedback = z.object({ kind: z.enum(FEEDBACK_KINDS) });
const Text = z.string().trim().min(1);

function text(value: unknown): string | undefined {
  return Text.safeParse(value).data;
}

/**
 * What our own tools do, by exact name. Each reads its arguments the way its handler does, and a
 * tool whose arguments name its target only by an id (a reminder, a chat, a remote agent, a memory)
 * is left out, as the reader could not recognise it.
 */
const BUILTIN_OUTCOMES: Readonly<Record<string, DescribeOutcome>> = {
  send_email(args) {
    const { data } = SentEmail.safeParse(args);
    return data && { kind: "send_email", to: [...new Set([...data.to, ...data.cc])], count: 1 };
  },
  draft_mac_mail(args) {
    const { data } = MailActions.draft_mac_mail.safeParse(args);
    return data && { kind: "draft_email", to: [...new Set([...data.to, ...(data.cc ?? [])])] };
  },
  delete_email(args) {
    const { data } = DeletedEmails.safeParse(args);
    return data && { kind: "delete_email", count: new Set(data.ids).size };
  },
  claim_email_address(args) {
    const { data: name } = BotEmailNameSchema.safeParse(args.name);
    return name ? { kind: "claim_email_name", name } : undefined;
  },
  create_calendar_event(args) {
    const { data } = CalendarActions.create_calendar_event.safeParse(args);
    if (!data) return undefined;
    const { title, timing, recurrence } = data.event;
    const { allDay, timeZone } = timing;
    const wall = (value: string) => (allDay ? value : wallClock(new Date(value), timeZone));
    const when = eventOutcomeTime({
      start: wall(timing.start),
      end: wall(timing.end),
      allDay,
      timeZone,
    });
    return when && { kind: "create_event", title, when, ...(recurrence ? { repeats: true } : {}) };
  },
  create_reminder(args) {
    const { data } = CalendarActions.create_reminder.safeParse(args);
    if (!data) return undefined;
    const { title, due } = data;
    const start =
      due && wallClock(new Date(due.at), due.timeZone).slice(0, "2026-01-01T09:00".length);
    return {
      kind: "create_reminder",
      title,
      ...(start ? { when: { start, timeZone: due.timeZone } } : {}),
    };
  },
  create_note(args) {
    const { data } = NotesActions.create_note.safeParse(args);
    return data && { kind: "create_note", title: data.title };
  },
  forget_secret(args) {
    const { data: name } = BotSecretName.safeParse(args.name);
    return name ? { kind: "delete", what: "credential", name } : undefined;
  },
  delete_shared_memory(args) {
    const name = text(args.path);
    return name ? { kind: "delete", what: "shared_memory", name } : undefined;
  },
  skill_delete(args) {
    // An id, when given, decides over the name.
    const name = args.skillId ? undefined : text(args.name);
    return name ? { kind: "delete", what: "skill", name } : undefined;
  },
  remove_mcp_server(args) {
    const name = text(args.name);
    return name ? { kind: "delete", what: "mcp_server", name } : undefined;
  },
  archive_bot(args) {
    // The call is refused unless this is the bot's exact name.
    const name = text(args.confirm_name ?? args.confirmName);
    return name ? { kind: "archive_bot", name } : undefined;
  },
  secret_request(args) {
    const { data } = SecretHttpRequest.safeParse(args);
    const site = data && URL.parse(data.url)?.host;
    return site ? { kind: "request_site", site, credential: data.name } : undefined;
  },
  generate_image: (args) =>
    text(args.prompt) ? { kind: "create_media", media: "image" } : undefined,
  // A call that names a job only looks up a video already being made.
  generate_video: (args) =>
    text(args.prompt) && args.jobId === undefined
      ? { kind: "create_media", media: "video" }
      : undefined,
  cloud_agent_launch(args) {
    const { data } = cloudAgentLaunchSchema.safeParse(args);
    if (!data) return undefined;
    if (!data.repository) return { kind: "start_coding_agent" };
    const { host, pathname, search, hash } = new URL(data.repository);
    if (search || hash) return undefined;
    return {
      kind: "start_coding_agent",
      repository: `${host}${pathname}`.replace(/(?:\.git)?\/?$/, ""),
    };
  },
  feedback(args) {
    const { data } = Feedback.safeParse(args);
    return data && { kind: "send_feedback", report: data.kind };
  },
};

/** Built-ins that delete for good, or, for an email name, that can never be changed after. */
const PERMANENT_BUILTINS = new Set([
  "delete_email",
  "claim_email_address",
  "forget_secret",
  "skill_delete",
]);

export function builtinOutcome(toolName: string): DescribeOutcome | undefined {
  return Object.hasOwn(BUILTIN_OUTCOMES, toolName) ? BUILTIN_OUTCOMES[toolName] : undefined;
}

export function builtinIsPermanent(toolName: string): boolean {
  return PERMANENT_BUILTINS.has(toolName);
}
