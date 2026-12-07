import type { CalendarToolCall, McpOwnerCallOutcome } from "@rakazo/adapter-kit";

/**
 * The email setting sent with every create, update and delete. The server's own default is
 * `ALL`, which emails every guest. The owner has not decided yet; the proposal is to send
 * nothing, so this is `NONE`. Flip this one constant to change it: the profile only matches a
 * server whose schema allows the value.
 */
export const EVENT_NOTIFICATION_LEVEL = "NONE";

type JsonType = "string" | "integer" | "boolean";

/**
 * Every tool this profile calls and the input properties it sends, with their JSON types. Both
 * `matches` and the argument builders read this table, so a server is accepted only when it takes
 * what the profile sends.
 */
export const TOOL_INPUTS = {
  list_calendars: { pageSize: "integer", pageToken: "string" },
  list_events: {
    calendarId: "string",
    startTime: "string",
    endTime: "string",
    timeZone: "string",
    orderBy: "string",
    pageSize: "integer",
    pageToken: "string",
  },
  create_event: {
    calendarId: "string",
    summary: "string",
    startTime: "string",
    endTime: "string",
    timeZone: "string",
    allDay: "boolean",
    location: "string",
    description: "string",
    notificationLevel: "string",
  },
  update_event: {
    eventId: "string",
    calendarId: "string",
    summary: "string",
    startTime: "string",
    endTime: "string",
    timeZone: "string",
    allDay: "boolean",
    location: "string",
    description: "string",
    notificationLevel: "string",
  },
  delete_event: { eventId: "string", calendarId: "string", notificationLevel: "string" },
} as const satisfies Record<string, Record<string, JsonType>>;

export type ToolName = keyof typeof TOOL_INPUTS;

type ToolArguments<T extends ToolName> = { [K in keyof (typeof TOOL_INPUTS)[T]]?: unknown };

/** Calls a tool with arguments the table knows, leaving out the ones that are not set. */
export function callTool<T extends ToolName>(
  call: CalendarToolCall,
  tool: T,
  args: ToolArguments<T>,
): Promise<McpOwnerCallOutcome> {
  return call(
    tool,
    Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function takesInputs(tool: ToolName, schema: unknown): boolean {
  if (!isRecord(schema) || !isRecord(schema.properties)) return false;
  const wanted: Record<string, JsonType> = TOOL_INPUTS[tool];
  for (const [name, type] of Object.entries(wanted)) {
    if (!Object.hasOwn(schema.properties, name)) return false;
    const property = schema.properties[name];
    if (!isRecord(property) || property.type !== type) return false;
    if (name === "notificationLevel") {
      if (!Array.isArray(property.enum) || !property.enum.includes(EVENT_NOTIFICATION_LEVEL)) {
        return false;
      }
    }
  }
  // A required input the profile never sends would make every call fail.
  const { required } = schema;
  return (
    required === undefined ||
    (Array.isArray(required) &&
      required.every((name) => typeof name === "string" && Object.hasOwn(wanted, name)))
  );
}

/**
 * Whether a tool list has every tool the profile calls, each taking the inputs it sends. Reads
 * only those tools' `properties` and never throws: it runs on every probe of every server.
 */
export function hasEveryTool(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  const found = new Set<ToolName>();
  for (const tool of tools) {
    if (
      !isRecord(tool) ||
      typeof tool.name !== "string" ||
      !Object.hasOwn(TOOL_INPUTS, tool.name)
    ) {
      continue;
    }
    const name = tool.name as ToolName;
    if (found.has(name)) continue;
    if (!takesInputs(name, tool.inputSchema)) return false;
    found.add(name);
  }
  return found.size === Object.keys(TOOL_INPUTS).length;
}
