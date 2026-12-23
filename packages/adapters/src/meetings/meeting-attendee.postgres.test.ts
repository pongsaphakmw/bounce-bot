import { randomUUID } from "node:crypto";
import { createDb, createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  ATTENDEE_ORIGIN,
  AttendeeEmulator,
  attendeeSecret,
} from "../providers/meeting/attendee/attendee-emulator.test-support.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { configuredMeetingProviders } from "./meeting-provider.js";
import { MeetingService } from "./meeting-service.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

describe.skipIf(!databaseUrl)("Attendee meetings in PostgreSQL", () => {
  it("cannot be moved backwards or made to work twice by a replayed webhook", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const emulator = new AttendeeEmulator();
    vi.stubGlobal("fetch", emulator.fetch);
    const { meeting } = await configuredMeetingProviders({
      MEETING_PROVIDER: "attendee",
      MEETING_API_URL: ATTENDEE_ORIGIN,
      MEETING_API_KEY: "fake-key",
      MEETING_WEBHOOK_SECRET: attendeeSecret,
    });
    const service = new MeetingService({
      prisma,
      jobs,
      provider: meeting!,
      events: createThreadEvents(prisma),
    });
    const organizationId = randomUUID();
    const userId = randomUUID();
    const spaceId = randomUUID();
    const botId = randomUUID();
    const email = `${userId}@meeting.example.test`;
    const actor = { userId, spaceId, email, isDeploymentOwner: false };

    const deliver = async (delivery: { raw: string; headers: Headers }) => {
      const observation = await service.parseWebhook(delivery.raw, delivery.headers);
      if (observation === "invalid") throw new Error("Refused delivery");
      if (observation !== "ignored") await service.accept(observation);
    };
    const session = (id: string) =>
      runAsSystem("read the session", () =>
        prisma.meetingSession.findUniqueOrThrow({ where: { id } }),
      );
    const calls = (path: string) =>
      emulator.requests.filter((request) => request.path.endsWith(path)).length;
    const join = (link: string) =>
      runAsTenant(actor, async () => {
        await service.join(actor, botId, link);
        const id = (await service.list(actor, botId)).meetings[0]!.id;
        return { id, externalId: (await session(id)).externalId! };
      });

    try {
      await runAsSystem("seed Attendee meeting fixture", async () => {
        const now = new Date();
        await prisma.user.create({ data: { id: userId, email, name: "Fixture" } });
        await prisma.organization.create({
          data: { id: organizationId, name: "Fixture", slug: organizationId, createdAt: now },
        });
        await prisma.space.create({ data: { id: spaceId, organizationId, name: "Fixture" } });
        await prisma.member.create({
          data: { id: randomUUID(), organizationId, userId, role: "owner", createdAt: now },
        });
        await prisma.spaceMember.create({
          data: {
            id: randomUUID(),
            organizationId,
            userId,
            spaceId,
            role: "owner",
            createdAt: now,
          },
        });
        await prisma.bot.create({
          data: { id: botId, userId, spaceId, color: "ink", name: "Atlas" },
        });
      });

      const first = await join("https://meet.google.com/abc-defg-hij");
      emulator.move(first.externalId, "waiting_room", "put_in_waiting_room");
      const waiting = emulator.delivery(first.externalId);
      await deliver(waiting);
      emulator.move(first.externalId, "joined_recording", "recording_permission_granted");
      const joined = emulator.delivery(first.externalId);
      await deliver(joined);
      await deliver(waiting);
      expect((await session(first.id)).status).toBe("joined");

      emulator.move(first.externalId, "ended", "post_processing_completed");
      const ended = emulator.delivery(first.externalId);
      await deliver(ended);
      await vi.waitFor(async () => {
        expect(emulator.bot(first.externalId).state).toBe("data_deleted");
        expect((await session(first.id)).recordingId).toBeNull();
      });
      for (const old of [waiting, joined, ended]) await deliver(old);
      expect((await session(first.id)).status).toBe("ready");
      expect(calls("/transcript")).toBe(1);
      expect(calls("/delete_data")).toBe(1);

      // A transcript that failed ends the meeting as failed, and its data is not kept.
      const second = await join("https://meet.google.com/xyz-abcd-efg");
      emulator.move(second.externalId, "joined_recording", "recording_permission_granted");
      emulator.move(second.externalId, "ended", "post_processing_completed");
      emulator.bot(second.externalId).transcription_state = "failed";
      const failed = emulator.delivery(second.externalId);
      await deliver(failed);
      await vi.waitFor(async () => {
        expect(await session(second.id)).toMatchObject({
          status: "failed",
          error: "The meeting transcript couldn’t be created.",
          recordingId: null,
        });
      });
      await deliver(failed);
      expect((await session(second.id)).status).toBe("failed");
      expect(calls("/delete_data")).toBe(2);
    } finally {
      vi.unstubAllGlobals();
      await jobs.close();
      await pool.end();
    }
  });
});
