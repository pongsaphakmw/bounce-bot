import type { PrismaClient } from "@rakazo/db";
import { expect, it } from "vitest";
import { loadRunSpendLimit } from "./run-spend-limit.js";

it("asks the database nothing when no limit is set", async () => {
  const queried: string[] = [];
  const prisma = new Proxy({} as PrismaClient, {
    get(_target, name) {
      queried.push(String(name));
      throw new Error("No limit is set");
    },
  });
  const run = {
    id: "run-1",
    spaceId: "space-1",
    botId: "bot-1",
    userId: "user-1",
    trigger: "user",
    limitedGoalId: null,
    routineId: null,
  };
  const unset = { bot: { runLimitCents: null }, thread: { limitedGoalId: null } };
  expect(await loadRunSpendLimit(prisma, run, { ...unset, origin: null })).toBeUndefined();
  const helper = { ...run, id: "run-2", trigger: "background_helper" };
  expect(await loadRunSpendLimit(prisma, helper, { ...unset, origin: run })).toBeUndefined();
  expect(queried).toEqual([]);
});
