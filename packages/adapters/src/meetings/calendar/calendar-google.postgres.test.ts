import { randomUUID } from "node:crypto";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  ATTENDEE_ORIGIN,
  AttendeeEmulator,
  attendeeSecret,
} from "../../providers/meeting/attendee/attendee-emulator.test-support.js";
import { AttendeeMeetingProvider } from "../../providers/meeting/attendee/attendee-meeting.js";
import { AttendeeScheduledBots } from "../../providers/meeting/attendee/attendee-scheduled-bots.js";
import { attendeeWebhookKey } from "../../providers/meeting/attendee/attendee-webhook.js";
import { GoogleCalendarEmulator } from "../../providers/meeting/google-calendar/google-calendar-emulator.test-support.js";
import { GoogleCalendarProvider } from "../../providers/meeting/google-calendar/google-calendar-provider.js";
import { GraphileJobPublisher } from "../../runs/wakeups/wakeup.js";
import { PrismaMeetingCalendarAccounts } from "./calendar-accounts.js";
import { MeetingCalendarService } from "./calendar-service.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

async function setup() {
  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  const jobs = new GraphileJobPublisher(pool);
  const org = randomUUID();
  const spaceId = randomUUID();
  const botId = randomUUID();
  const owner = { spaceId, userId: randomUUID() };
  let now = new Date();
  const google = new GoogleCalendarEmulator();
  const attendee = new AttendeeEmulator();
  const connection = { origin: ATTENDEE_ORIGIN, apiKey: "fake-key", fetch: attendee.fetch };
  const accounts = new PrismaMeetingCalendarAccounts(prisma, "test-encryption-key-for-calendars");
  const vault = { sealFails: false };
  const provider = new GoogleCalendarProvider({
    clientId: "fake-client",
    clientSecret: "fake-secret",
    fetch: google.fetch,
    accounts,
    bots: new AttendeeScheduledBots({
      ...connection,
      meeting: new AttendeeMeetingProvider({
        ...connection,
        webhookKey: attendeeWebhookKey(attendeeSecret)!,
      }),
    }),
    participantProvider: "attendee",
    now: () => now,
  });
  const service = new MeetingCalendarService({
    prisma,
    provider,
    jobs,
    accounts: {
      load: accounts.load.bind(accounts),
      seal: async (...args) => {
        // Stands for a process that dies between Google's answer and the write.
        if (vault.sealFails) throw new Error("The process stopped");
        return accounts.seal(...args);
      },
    },
    webOrigin: "https://rakazo.example.test",
    oauthStateKey: "offline-fixture-key",
    enabled: (space) => space === spaceId,
    buildJoin: (input) => input,
    publish: vi.fn(async () => {}),
    now: () => now,
  });

  await runAsSystem("seed Google calendar fixture", async () => {
    await prisma.organization.create({
      data: { id: org, name: "Google test", slug: org, createdAt: now },
    });
    await prisma.space.create({ data: { id: spaceId, name: "Google test", organizationId: org } });
    const { userId } = owner;
    await prisma.user.create({
      data: { id: userId, name: "Calendar fixture", email: `${userId}@rakazo.test` },
    });
    await prisma.member.create({
      data: { id: randomUUID(), organizationId: org, userId, role: "member", createdAt: now },
    });
    await prisma.spaceMember.create({
      data: {
        id: randomUUID(),
        organizationId: org,
        spaceId,
        userId,
        role: "member",
        createdAt: now,
      },
    });
    await prisma.bot.create({
      data: { id: botId, spaceId, userId, name: "Atlas", color: "ink" },
    });
  });

  const signIn = () =>
    runAsTenant(owner, async () => {
      const { state, authorizationUrl } = await service.authorization.begin(owner, "web", {
        botId,
      });
      expect(new URL(authorizationUrl).host).toBe("accounts.google.com");
      await service.authorization.complete(owner, state, "fake-code");
    });
  const row = () =>
    runAsSystem("read the calendar connection", () =>
      prisma.meetingCalendarConnection.findFirst({ where: owner }),
    );
  const cleanup = async () => {
    await runAsSystem("remove Google calendar fixture", async () => {
      await prisma.meetingSession.deleteMany({ where: { spaceId } });
      await prisma.meetingCalendarConnection.deleteMany({ where: { spaceId } });
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.user.deleteMany({ where: { id: owner.userId } });
    });
    await jobs.close();
    await prisma.$disconnect();
    await pool.end();
  };
  return {
    prisma,
    pool,
    service,
    google,
    attendee,
    owner,
    botId,
    signIn,
    row,
    cleanup,
    vault,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

const hour = 60 * 60_000;
const eventAt = (startsAt: number) => ({
  id: "planning",
  summary: "Planning",
  start: { dateTime: new Date(startsAt).toISOString() },
  end: { dateTime: new Date(startsAt + hour).toISOString() },
  hangoutLink: "https://meet.google.com/abc-defg-hij",
});

postgres("Google meeting calendars with Attendee (PostgreSQL)", () => {
  it("books a bot, follows the event, and revokes the sign-in on disconnect", async () => {
    const test = await setup();
    const { service, google, attendee, owner, botId } = test;
    try {
      const startsAt = Date.now() + 24 * hour;
      google.put(eventAt(startsAt));
      await test.signIn();
      const stored = (await test.row())!;
      expect(stored.externalCalendarId).toBeTruthy();
      expect(stored.accountCiphertext).toBeTruthy();
      expect(stored.accountCiphertext).not.toContain(google.refreshToken);

      const view = () => runAsTenant(owner, () => service.upcoming(owner, botId));
      expect(await view()).toMatchObject({
        connected: true,
        signIn: "oauth",
        calendarLabel: "Google Calendar",
      });
      await runAsTenant(owner, () => service.setAutoJoin(owner, botId, true));
      const booked = () => attendee.bots.filter((bot) => bot.state === "scheduled");
      expect(booked()).toHaveLength(1);
      expect(booked()[0]!.config.join_at).toBe(new Date(startsAt).toISOString());

      google.put(eventAt(startsAt + hour));
      await service.sync(stored.id);
      expect(booked()).toHaveLength(1);
      expect(booked()[0]!.config.join_at).toBe(new Date(startsAt + hour).toISOString());

      // An outage is not an empty calendar.
      google.fail("/calendar/v3/", 503);
      await expect(service.sync(stored.id)).rejects.toMatchObject({ delayMs: 60_000 });
      expect(booked()).toHaveLength(1);

      google.put({ id: "planning", status: "cancelled" });
      await service.sync(stored.id);
      expect(booked()).toHaveLength(0);

      google.put(eventAt(startsAt));
      await service.sync(stored.id);
      expect(booked()).toHaveLength(1);
      await runAsTenant(owner, () => service.disconnect(owner));
      expect(booked()).toHaveLength(0);
      expect(google.revoked).toContain(google.refreshToken);
      expect(await test.row()).toBeNull();

      const { rows } = await test.pool.query(
        "select count(*)::int as leaked from graphile_worker._private_jobs where payload::text like $1",
        [`%${google.refreshToken}%`],
      );
      expect(rows[0].leaked).toBe(0);
    } finally {
      await test.cleanup();
    }
  });

  it("shows disconnected and releases the bot when Google refuses the sign-in", async () => {
    const test = await setup();
    const { service, google, attendee, owner, botId } = test;
    try {
      google.put(eventAt(Date.now() + 24 * hour));
      await test.signIn();
      await runAsTenant(owner, () => service.setAutoJoin(owner, botId, true));
      const { id } = (await test.row())!;
      google.revoked.add(google.refreshToken);
      google.expireAccessTokens();
      // The first pass learns the access token is dead; the retry learns why.
      await expect(service.sync(id)).rejects.toThrow();
      await service.sync(id);
      expect(attendee.bots.filter((bot) => bot.state === "scheduled")).toHaveLength(0);
      expect(await test.row()).toBeNull();
    } finally {
      await test.cleanup();
    }
  });

  it("leaves no half-connected calendar after an unfinished sign-in", async () => {
    const test = await setup();
    const { service, owner, botId } = test;
    try {
      test.vault.sealFails = true;
      await expect(test.signIn()).rejects.toThrow("The process stopped");
      const stored = (await test.row())!;
      expect(stored).toMatchObject({ externalCalendarId: null, accountCiphertext: null });
      expect(await runAsTenant(owner, () => service.upcoming(owner, botId))).toMatchObject({
        connected: false,
        connecting: true,
      });
      test.advance(11 * 60_000);
      await service.sync(stored.id);
      expect(await test.row()).toBeNull();
    } finally {
      await test.cleanup();
    }
  });
});
