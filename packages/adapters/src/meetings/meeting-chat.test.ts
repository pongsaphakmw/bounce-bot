import { expect, it } from "vitest";
import { readChatMeeting } from "./meeting-chat.js";
import { meetingTranscriptText } from "./meeting-transcript.js";

it("keeps a character spanning the transcript page boundary intact across tool calls", async () => {
  const turn = { speaker: "Sam", startMs: 0, text: "" };
  turn.text = `${"a".repeat(7_999 - meetingTranscriptText([turn]).length)}🎉 done`;
  const transcript = JSON.stringify([turn]);
  const prisma = {
    meetingSession: { findFirst: async () => ({ id: "meeting", transcript, attendees: null }) },
  } as unknown as Parameters<typeof readChatMeeting>[0];
  const read = (offset: number) =>
    readChatMeeting(prisma, { spaceId: "s", botId: "b" }, "meeting", offset);
  const first = await read(0);
  expect(first?.next_offset).toBe(7_999);
  const second = await read(first!.next_offset!);
  expect(second?.transcript).toBe("🎉 done");
  expect(second?.next_offset).toBeNull();
});

it("tells the bot on every page that parts of a meeting are missing", async () => {
  const transcript = JSON.stringify([{ speaker: "Sam", startMs: 0, text: "a".repeat(9_000) }]);
  const note = "Parts of the meeting couldn’t be transcribed.";
  const read = (error: string | null, offset: number) =>
    readChatMeeting(
      {
        meetingSession: {
          findFirst: async () => ({ id: "meeting", transcript, attendees: null, error }),
        },
      } as unknown as Parameters<typeof readChatMeeting>[0],
      { spaceId: "s", botId: "b" },
      "meeting",
      offset,
    );
  expect(await read(note, 0)).toMatchObject({ note });
  expect(await read(note, 8_000)).toMatchObject({ note });
  expect(await read(null, 0)).not.toHaveProperty("note");
});
