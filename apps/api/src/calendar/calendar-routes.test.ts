import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

it("refuses every calendar route after reading only the account's labs", async () => {
  const query = vi.fn(() => {
    throw new Error("Unexpected database access");
  });
  const findUnique = vi.fn(async () => ({ labs: ["board"] }));
  // A route that writes also checks first that the Space is not paused.
  const fakes: Record<PropertyKey, unknown> = {
    user: { findUnique },
    space: { findUnique: async () => ({ pausedAt: null }) },
  };
  const prisma = new Proxy(fakes, { get: (target, key) => target[key] ?? query });
  const calendar = new Proxy({}, { get: () => query });
  const client = createRouterClient(
    createRouter({ prisma, env: {}, calendar } as unknown as RouterDeps),
    { context: { actor } },
  );
  const own = { calendar: { source: "own" as const }, eventId: "event-1" };
  const timing = { allDay: true as const, start: "2026-12-07", end: "2026-12-08" };
  const calls = [
    () => client.calendar.sources({}),
    () => client.calendar.events({ from: "2026-12-07", to: "2026-12-14", timeZone: "UTC" }),
    () =>
      client.calendar.createEvent({
        calendar: { source: "own" },
        event: { title: "Dentist", timing },
        clientNonce: "nonce-1",
      }),
    () => client.calendar.updateEvent({ ref: own, scope: "this", changes: { title: "Dentist" } }),
    () => client.calendar.removeEvent({ ref: own, scope: "this" }),
  ];
  for (const call of calls) await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(findUnique).toHaveBeenCalledWith({ where: { id: actor.userId }, select: { labs: true } });
  expect(query).not.toHaveBeenCalled();
});
