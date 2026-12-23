import { randomUUID } from "node:crypto";
import { RetryJobLaterError } from "@rakazo/adapter-kit";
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

/** A Space with one bot, and the member who owns it. */
async function seed(prisma: ReturnType<typeof createDb>["prisma"]) {
  const organizationId = randomUUID();
  const userId = randomUUID();
  const spaceId = randomUUID();
  const botId = randomUUID();
  const email = `${userId}@meeting.example.test`;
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
    await prisma.bot.create({ data: { id: botId, userId, spaceId, color: "ink", name: "Atlas" } });
  });
  return { userId, spaceId, email, isDeploymentOwner: false, botId };
}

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

    const actor = await seed(prisma);
    const botId = actor.botId;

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

      // A transcript with nothing in it fails the meeting, and its data is not kept.
      const second = await join("https://meet.google.com/xyz-abcd-efg");
      emulator.move(second.externalId, "joined_recording", "recording_permission_granted");
      emulator.move(second.externalId, "ended", "post_processing_completed");
      emulator.bot(second.externalId).transcription_state = "failed";
      const spoken = emulator.utterances;
      emulator.utterances = [];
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

      // With some of it transcribed, that is imported and marked as partial.
      emulator.utterances = spoken;
      const third = await join("https://meet.google.com/ddd-dddd-ddd");
      emulator.move(third.externalId, "joined_recording", "recording_permission_granted");
      emulator.move(third.externalId, "ended", "post_processing_completed");
      emulator.bot(third.externalId).transcription_state = "failed";
      await deliver(emulator.delivery(third.externalId));
      await vi.waitFor(async () => {
        expect(await session(third.id)).toMatchObject({
          status: "ready",
          error: "Parts of the meeting couldn’t be transcribed.",
          recordingId: null,
        });
      });
      const { turns } = await runAsTenant(actor, () => service.transcript(actor, third.id));
      expect(turns).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      await jobs.close();
      await pool.end();
    }
  });

  it("deletes what a deleted bot's participant captured once it has finished, then stops", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const emulator = new AttendeeEmulator();
    emulator.nextId = 100;
    let beforeCreate: (() => Promise<unknown>) | undefined;
    vi.stubGlobal("fetch", (async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/api/v1/bots")) await beforeCreate?.();
      return emulator.fetch(input, init);
    }) satisfies typeof fetch);
    const { meeting } = await configuredMeetingProviders({
      MEETING_PROVIDER: "attendee",
      MEETING_API_URL: ATTENDEE_ORIGIN,
      MEETING_API_KEY: "fake-key",
      MEETING_WEBHOOK_SECRET: attendeeSecret,
    });
    const dependencies = { prisma, jobs, provider: meeting!, events: createThreadEvents(prisma) };
    const service = new MeetingService(dependencies);
    const actor = await seed(prisma);
    const botId = actor.botId;
    const queued = async (sessionId: string) => {
      const { rows } = await pool.query(
        `select j.max_attempts from graphile_worker._private_jobs j where j.key = $1`,
        [`meeting:${sessionId}:expire`],
      );
      return rows as { max_attempts: number }[];
    };
    const join = (link: string) =>
      runAsTenant(actor, async () => {
        await service.join(actor, botId, link);
        const id = (await service.list(actor, botId)).meetings[0]!.id;
        const row = await runAsSystem("read the session", () =>
          prisma.meetingSession.findUniqueOrThrow({ where: { id } }),
        );
        return { id, externalId: row.externalId! };
      });

    try {
      const inCall = await join("https://meet.google.com/abc-defg-hij");
      emulator.move(inCall.externalId, "joined_recording", "recording_permission_granted");
      const waiting = await join("https://meet.google.com/bbb-bbbb-bbb");
      emulator.move(waiting.externalId, "waiting_room", "put_in_waiting_room");
      // Left already, with the provider still working out what it captured.
      const processing = await join("https://meet.google.com/ccc-cccc-ccc");
      emulator.move(processing.externalId, "joined_recording", "recording_permission_granted");
      emulator.move(processing.externalId, "post_processing", "meeting_ended");
      const delivery = emulator.delivery(processing.externalId);
      const observation = await service.parseWebhook(delivery.raw, delivery.headers);
      if (typeof observation === "string") throw new Error("Refused delivery");
      await service.accept(observation);

      const retirements = await runAsSystem("delete the bot", () =>
        prisma.$transaction(async (tx) => {
          const found = await service.recordBotRetirements(tx, {
            spaceId: actor.spaceId,
            id: botId,
          });
          await tx.bot.delete({ where: { id: botId } });
          return found;
        }),
      );
      expect(retirements).toHaveLength(3);
      await service.retireDeletedBotSessions(retirements);
      for (const { id } of [inCall, waiting, processing]) {
        expect(await queued(id)).toEqual([{ max_attempts: 15 }]);
      }
      expect(emulator.bot(inCall.externalId).state).toBe("leaving");

      // A restarted worker has only the queued payload to go on.
      const restarted = new MeetingService(dependencies);
      const payload = (sessionId: string) =>
        retirements.find((job) => job.payload.sessionId === sessionId)!.payload;
      for (const { id } of [inCall, waiting, processing]) {
        await expect(restarted.work(payload(id))).rejects.toBeInstanceOf(RetryJobLaterError);
      }
      emulator.move(inCall.externalId, "ended", "post_processing_completed");
      emulator.move(processing.externalId, "ended", "post_processing_completed");
      emulator.move(waiting.externalId, "fatal_error", "could_not_join_meeting");
      for (const { id } of [inCall, waiting, processing]) await restarted.work(payload(id));
      expect(emulator.bot(inCall.externalId).state).toBe("data_deleted");
      expect(emulator.bot(processing.externalId).state).toBe("data_deleted");
      // Nothing was captured in the waiting room, so there is nothing to delete.
      expect(emulator.bot(waiting.externalId).state).toBe("fatal_error");
      await restarted.work(payload(inCall.id));
      await restarted.work({
        sessionId: inCall.id,
        action: "expire",
        detached: { provider: "attendee", externalId: "bot_GoneAlready00001" },
      });

      // The row can also disappear while the join is still in flight.
      const second = await seed(prisma);
      let sessionId = "";
      beforeCreate = () =>
        runAsSystem("delete the bot mid-join", async () => {
          sessionId = (
            await prisma.meetingSession.findFirstOrThrow({ where: { botId: second.botId } })
          ).id;
          await prisma.bot.delete({ where: { id: second.botId } });
        });
      await runAsTenant(second, () =>
        service.join(second, second.botId, "https://meet.google.com/abc-defg-hij"),
      ).catch(() => {});
      expect(sessionId).not.toBe("");
      expect(await queued(sessionId)).toEqual([{ max_attempts: 15 }]);
    } finally {
      vi.unstubAllGlobals();
      await jobs.close();
      await pool.end();
    }
  });
});
