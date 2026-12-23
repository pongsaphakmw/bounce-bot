import type { MeetingAttendance, MeetingAttendee } from "@rakazo/contracts";

const SECOND = 1000;
const MAX_ATTENDEES = 1000;
const MAX_INTERVALS = 100;

interface AttendancePerson {
  id: number;
  name?: string | null;
  is_host?: boolean | null;
}

/** `relative` is seconds from the start of the recording. */
interface AttendanceEvent {
  action: string;
  participant: { id: number };
  timestamp: { relative: number };
}

/**
 * Joins and leaves per participant id, so two people with one display name, or one person who
 * rejoined, stay apart. A leave as someone's first event means they were there before the
 * recording began.
 */
export function meetingAttendance(
  people: AttendancePerson[],
  events: AttendanceEvent[],
  { selfName, skipId }: { selfName?: string; skipId?: number } = {},
): MeetingAttendance {
  let complete = true;
  const roster = new Set(people.map(({ id }) => id));
  const intervals = new Map<number, MeetingAttendee["intervals"]>();
  const ordered = [...events].sort((a, b) => a.timestamp.relative - b.timestamp.relative);
  for (const { action, participant, timestamp } of ordered) {
    if (action !== "join" && action !== "leave") continue;
    if (!roster.has(participant.id)) {
      complete = false;
      continue;
    }
    const at = Math.max(0, Math.round(timestamp.relative * SECOND));
    const list = intervals.get(participant.id) ?? [];
    intervals.set(participant.id, list);
    const open = list.at(-1);
    if (action === "join") {
      if (!open || open.leftMs !== undefined) list.push({ joinedMs: at });
    } else if (open && open.leftMs === undefined) open.leftMs = at;
    else if (!open) list.push({ joinedMs: 0, leftMs: at });
  }
  const self = selfName && botSeat(people, intervals, selfName);
  const attendees: MeetingAttendee[] = [];
  for (const person of people) {
    if (person.id === skipId || person.id === self) continue;
    const name = person.name?.trim();
    if (!name) {
      complete = false;
      continue;
    }
    const stays = intervals.get(person.id) ?? [];
    // Without a join or leave the provider never said when they were in the call.
    if (!stays.length || stays.length > MAX_INTERVALS) complete = false;
    attendees.push({
      name: name.slice(0, 256),
      ...(person.is_host && { host: true }),
      intervals: stays.slice(0, MAX_INTERVALS),
    });
  }
  attendees.sort(
    (a, b) => (a.intervals[0]?.joinedMs ?? Infinity) - (b.intervals[0]?.joinedMs ?? Infinity),
  );
  if (attendees.length > MAX_ATTENDEES) complete = false;
  return { attendees: attendees.slice(0, MAX_ATTENDEES), complete };
}

/**
 * The provider marks no participant as a bot, so the bot is the earliest to join under its own
 * name; anyone else with that name is a person and stays.
 */
function botSeat(
  people: AttendancePerson[],
  intervals: Map<number, MeetingAttendee["intervals"]>,
  selfName: string,
) {
  const joined = (id: number) => intervals.get(id)?.[0]?.joinedMs ?? Infinity;
  return people
    .filter(({ name }) => name?.trim() === selfName)
    .reduce<number | undefined>(
      (earliest, { id }) =>
        earliest === undefined || joined(id) < joined(earliest) ? id : earliest,
      undefined,
    );
}
