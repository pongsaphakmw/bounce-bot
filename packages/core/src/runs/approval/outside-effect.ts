/** Built-ins no approval mode asks about that reach other people or bots, or work beside the chat. */
const UNASKED_OUTSIDE_TOOLS: ReadonlySet<string> = new Set([
  "broadcast_team_chat_reply",
  "call_user",
  "connect_agent",
  "create_child_routine",
  "create_group",
  "delete_team_chat_message",
  "handoff_to_bot",
  "message_agent",
  "message_bot",
  "post_to_group",
  "save_collection",
  "schedule_cancel",
  "schedule_create",
  "schedule_update",
  "spawn_bot",
  "ticket_comment",
  "ticket_create",
  "ticket_update",
  "update_group",
]);

const CALENDAR_WRITES: ReadonlySet<unknown> = new Set(["create", "update", "delete"]);
/** Page steps that send something or press a button; a filled field stays on the page until then. */
const PAGE_SENDING_KINDS: ReadonlySet<unknown> = new Set([
  "click",
  "type",
  "upload",
  "fill_pay_token",
]);
const DESKTOP_TYPING_KINDS: ReadonlySet<unknown> = new Set(["type", "key"]);

/**
 * Whether a call no approval mode asks about still acts outside the chat, so the person's own rules
 * are checked before it. Opening a page or file is a read, as a fetch is. A click on the desktop
 * carries only where it lands, which no rule can be held to, so it is not checked.
 */
export function actsOutsideUnasked(toolName: string, args: Record<string, unknown>): boolean {
  if (UNASKED_OUTSIDE_TOOLS.has(toolName)) return true;
  switch (toolName) {
    case "shell":
      return true;
    case "sandbox":
      return args.action === "exec";
    case "workspace_calendar":
      return CALENDAR_WRITES.has(args.action);
    case "launch_app":
      return hasText(args.uri);
    case "browser_act":
      return steps(args).some((step) => PAGE_SENDING_KINDS.has(step.kind));
    case "computer_act":
      return steps(args).some((step) => DESKTOP_TYPING_KINDS.has(step.kind) || hasText(step.uri));
    default:
      return false;
  }
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function steps(args: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(args.actions)
    ? args.actions.filter(
        (step): step is Record<string, unknown> => step !== null && typeof step === "object",
      )
    : [];
}
