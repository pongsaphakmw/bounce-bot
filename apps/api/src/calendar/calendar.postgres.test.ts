import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRouterClient } from "@orpc/server";
import { CalendarService } from "@rakazo/adapters";
import type { Actor, AppEventDraft } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, calendarChangesScope, createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

const own = { source: "own" } as const;
const dentist: AppEventDraft = {
  title: "Dentist",
  timing: {
    allDay: false,
    start: "2026-12-08T09:00:00.000Z",
    end: "2026-12-08T10:00:00.000Z",
    timeZone: "Europe/Berlin",
  },
  location: "Main Street",
};

describePostgres("calendar app wiring", () => {
  it("serves the calendar over HTTP once the account turns it on in Labs", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "rakazo-calendar-test-"));
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      webOrigin: "http://127.0.0.1:5173",
      authUrl: "http://127.0.0.1:5173",
    });
    try {
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
        body: JSON.stringify({
          email: `calendar-${Date.now()}@rakazo.test`,
          password: "test-password-123",
          name: "Calendar tester",
        }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = signup.headers
        .getSetCookie()
        .map((header) => header.split(";")[0])
        .join("; ");
      const call = (procedure: string, json: unknown = {}) =>
        handles.app.request(`/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin: "http://127.0.0.1:5173" },
          body: JSON.stringify({ json }),
        });
      const ref = { calendar: own, eventId: "missing-event" };
      const calls = [
        ["calendar/sources", {}],
        ["calendar/events", { from: "2026-12-07", to: "2026-12-14", timeZone: "UTC" }],
        ["calendar/createEvent", { calendar: own, event: dentist, clientNonce: randomUUID() }],
        ["calendar/updateEvent", { ref, scope: "this", changes: { title: "Dentist" } }],
        ["calendar/removeEvent", { ref, scope: "this" }],
      ] as const;
      for (const [procedure, input] of calls) {
        const response = await call(procedure, input);
        expect(response.status, procedure).toBe(403);
        expect(await response.json()).toMatchObject({ json: { code: "FORBIDDEN" } });
      }

      const enabled = await call("preferences/update", {
        labToggle: { feature: "calendar", enabled: true },
      });
      expect(enabled.status).toBe(200);
      const sources = await call("calendar/sources");
      expect(sources.status).toBe(200);
      expect(await sources.json()).toMatchObject({
        json: { sources: [{ source: "own", calendars: [{ ref: own, writable: true }] }] },
      });
      const created = await call("calendar/createEvent", {
        calendar: own,
        event: dentist,
        clientNonce: randomUUID(),
      });
      expect(created.status).toBe(200);
      const { json: event } = (await created.json()) as { json: { ref: unknown } };
      const read = await call("calendar/events", {
        from: "2026-12-07",
        to: "2026-12-14",
        timeZone: "UTC",
      });
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ json: { events: [event], sources: [] } });
      const missing = await call("calendar/removeEvent", { ref, scope: "this" });
      expect(missing.status).toBe(404);
    } finally {
      await handles.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describePostgres("own calendar events (PostgreSQL)", () => {
  let runtime: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  let system: PrismaClient;
  const id = (label: string) => `${label}-${randomUUID()}`;
  const organizationId = id("org");
  const spaceId = id("space");
  const userA = id("user-a");
  const userB = id("user-b");
  const actor = (userId: string): Actor => ({
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });

  beforeAll(async () => {
    runtime = createDb(process.env.DATABASE_URL!);
    const ownerUrl = process.env.DATABASE_MIGRATION_URL;
    if (!ownerUrl || ownerUrl === process.env.DATABASE_URL)
      throw new Error("DATABASE_MIGRATION_URL must name the table owner login");
    owner = createDb(ownerUrl);
    system = asSystem(runtime.prisma);
    for (const user of [userA, userB])
      await system.user.create({
        data: { id: user, name: user, email: `${user}@rakazo.test`, emailVerified: true },
      });
    await system.organization.create({
      data: { id: organizationId, name: "Calendar", slug: organizationId, createdAt: new Date() },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "Calendar" } });
  });

  afterAll(async () => {
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: { in: [userA, userB] } } });
    for (const db of [runtime, owner]) {
      await db?.prisma.$disconnect();
      await db?.pool.end();
    }
  });

  afterEach(async () => {
    await system.calendarEvent.deleteMany({ where: { spaceId } });
  });

  // The runtime login enforces row-level security; the owner login bypasses it, so there only
  // the queries' own filters keep members apart.
  describe.each([
    ["the runtime login", () => runtime.prisma],
    ["the owner login, without row-level security", () => owner.prisma],
  ])("through %s", (_login, prismaFor) => {
    const clients = () => {
      const publishSpaceChange = vi.fn(async () => {});
      const prisma = prismaFor();
      const router = createRouter({
        prisma,
        env: { deploymentLabs: ["calendar"] },
        events: { publishSpaceChange },
        calendar: new CalendarService({ prisma, events: { publishSpaceChange } }),
      } as unknown as RouterDeps);
      const as = (userId: string) =>
        createRouterClient(router, { context: { actor: actor(userId) } }).calendar;
      return { a: as(userA), b: as(userB), publishSpaceChange };
    };
    const week = { from: "2026-12-07", to: "2026-12-14", timeZone: "UTC" };

    it("keeps a member's events from everyone else in the Space", async () => {
      const { a, b, publishSpaceChange } = clients();
      const event = await a.createEvent({ calendar: own, event: dentist, clientNonce: "nonce-a" });
      expect(publishSpaceChange).toHaveBeenCalledWith(
        calendarChangesScope(spaceId, userA),
        "calendar",
      );

      expect(await b.events(week)).toEqual({ events: [], sources: [] });
      await expect(
        b.updateEvent({ ref: event.ref, scope: "this", changes: { title: "Taken" } }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(b.removeEvent({ ref: event.ref, scope: "this" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await a.events(week)).toEqual({ events: [event], sources: [] });
    });

    it("returns the first event for a repeated create", async () => {
      const { a } = clients();
      const first = await a.createEvent({ calendar: own, event: dentist, clientNonce: "nonce-1" });
      const again = await a.createEvent({
        calendar: own,
        event: { ...dentist, title: "Dentist again" },
        clientNonce: "nonce-1",
      });
      expect(again).toEqual(first);
      await expect(system.calendarEvent.count({ where: { spaceId } })).resolves.toBe(1);
    });

    it("reads the timed and all-day events that fall in the days asked for", async () => {
      const { a } = clients();
      const create = async (title: string, timing: AppEventDraft["timing"]) =>
        (await a.createEvent({ calendar: own, event: { title, timing }, clientNonce: title })).ref
          .eventId;
      const zone = "Pacific/Kiritimati";
      // The week starts at 2026-12-06T10:00Z there.
      // Ends as the week starts.
      await create("Late Sunday", {
        allDay: false,
        start: "2026-12-06T09:00:00Z",
        end: "2026-12-06T10:00:00Z",
        timeZone: zone,
      });
      const monday = await create("Monday", {
        allDay: false,
        start: "2026-12-06T09:30:00Z",
        end: "2026-12-06T10:30:00Z",
        timeZone: zone,
      });
      const holiday = await create("Holiday", {
        allDay: true,
        start: "2026-12-13",
        end: "2026-12-14",
      });
      // Its stored span reaches into the week, so only its dates keep it out.
      await create("Sunday", {
        allDay: true,
        start: "2026-12-06",
        end: "2026-12-07",
      });
      const { events } = await a.events({ ...week, timeZone: zone });
      expect(events.map((event) => event.ref.eventId)).toEqual([monday, holiday]);
    });

    it("changes only the fields given, and every timing column when an event becomes all-day", async () => {
      const { a } = clients();
      const event = await a.createEvent({
        calendar: own,
        event: { ...dentist, notes: "Bring the forms" },
        clientNonce: "nonce-2",
      });
      const changed = await a.updateEvent({
        ref: event.ref,
        scope: "this",
        changes: {
          title: "Dentist, moved",
          timing: { allDay: true, start: "2026-12-09", end: "2026-12-10" },
          location: "",
        },
      });
      expect(changed).toEqual({
        ref: event.ref,
        title: "Dentist, moved",
        timing: { allDay: true, start: "2026-12-09", end: "2026-12-10" },
        notes: "Bring the forms",
        editable: true,
      });
      expect(await a.events(week)).toEqual({ events: [changed], sources: [] });
      const [stored] = await system.$queryRaw<Array<{ title: string; notes: string }>>`
        SELECT title, notes FROM calendar_events WHERE id = ${event.ref.eventId}`;
      expect(stored).toEqual({
        title: expect.stringMatching(/^rkz1:/),
        notes: expect.stringMatching(/^rkz1:/),
      });
    });
  });
});
