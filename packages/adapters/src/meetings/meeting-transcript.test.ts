import { describe, expect, it } from "vitest";
import {
  meetingAttendeesForModel,
  meetingTranscriptArtifact,
  meetingTranscriptText,
  PARTIAL_TRANSCRIPT_NOTE,
  readMeetingAttendance,
} from "./meeting-transcript.js";

describe("meeting attendance", () => {
  it("treats stored attendance it cannot read as unknown, not as nobody", () => {
    expect(readMeetingAttendance("meeting-1", "not json")).toBeNull();
    expect(readMeetingAttendance("meeting-1", JSON.stringify([{ name: "Alex" }]))).toBeNull();
    expect(readMeetingAttendance("meeting-1", null)).toBeNull();
  });

  it("gives the model each stay on the transcript's clock", () => {
    expect(
      meetingAttendeesForModel({
        attendees: [
          { name: "Alex Rivera", host: true, intervals: [{ joinedMs: 0 }] },
          { name: "Jordan Lee", intervals: [{ joinedMs: 312_000, leftMs: 1_140_000 }] },
        ],
        complete: false,
      }),
    ).toEqual({
      attendees: [
        { name: "Alex Rivera", host: true, in_call: ["0:00-end"] },
        { name: "Jordan Lee", in_call: ["5:12-19:00"] },
      ],
      attendees_complete: false,
    });
  });

  it("keeps the first page small and says when it left anyone or any stay out", () => {
    const stays = Array.from({ length: 11 }, (_, index) => ({ joinedMs: index * 1_000 }));
    const many = Array.from({ length: 51 }, (_, index) => ({
      name: `Person ${index}`,
      intervals: [],
    }));
    const tooManyPeople = meetingAttendeesForModel({ attendees: many, complete: true });
    expect(tooManyPeople.attendees).toHaveLength(50);
    expect(tooManyPeople.attendees_complete).toBe(false);
    const tooManyStays = meetingAttendeesForModel({
      attendees: [{ name: "Alex", intervals: stays }],
      complete: true,
    });
    expect(tooManyStays.attendees[0]?.in_call).toHaveLength(10);
    expect(tooManyStays.attendees_complete).toBe(false);
  });
});

describe("meeting transcript file", () => {
  const turns = [{ speaker: "Alex", startMs: 0, text: "Hello" }];
  const row = {
    id: "meeting-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-1",
    createdAt: new Date("2026-12-23T03:00:00Z"),
    closedAt: null,
  };

  it("puts the partial-transcript note once, at the top, and only when it is partial", () => {
    const partial = meetingTranscriptText(turns, true);
    expect(partial).toBe(`${PARTIAL_TRANSCRIPT_NOTE}\n\n[0:00] Alex: Hello`);
    expect(partial.split(PARTIAL_TRANSCRIPT_NOTE)).toHaveLength(2);
    expect(meetingTranscriptText(turns)).toBe("[0:00] Alex: Hello");
  });

  it("sizes and hashes the file with the note, so the artifact matches what is served", () => {
    const partial = meetingTranscriptArtifact(row, turns, true);
    const complete = meetingTranscriptArtifact(row, turns, false);
    expect(partial.size).toBe(Buffer.byteLength(meetingTranscriptText(turns, true)));
    expect(partial.hash).not.toBe(complete.hash);
    expect(complete.size).toBe(Buffer.byteLength("[0:00] Alex: Hello"));
  });
});
