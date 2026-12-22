import type { Actor, MessageBlock } from "@rakazo/contracts";
import {
  createDb,
  createRepos,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { listRoutineRuns } from "../routines/routine-runs.js";
import { listSpaceRuns } from "./runs.js";
import { resolveThreadTarget } from "./thread-target.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

const expired = (redone?: true): MessageBlock => ({
  kind: "ask",
  text: "Send the sample?",
  status: "answered",
  answer: "deny",
  expired: true,
  ...(redone ? { redone } : {}),
});

describe.skipIf(!enabled)("how a run ended, in activity (PostgreSQL)", () => {
  it("says so from stored state alone", async () => {
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "fixture",
        address: `run-outcomes-${crypto.randomUUID()}`,
      }),
    );
    const actor: Actor = { ...identity, email: "fixture@example.test", isDeploymentOwner: false };
    try {
      await runAsTenant(actor, async () => {
        const repos = createRepos(prisma);
        let sequence = 0;
        const saveRun = async (
          data: { status?: string; endReason?: string; trigger?: string; routineId?: string },
          scope?: { botId: string; threadId: string },
        ) => {
          sequence += 1;
          let chat = scope;
          if (!chat) {
            const bot = await repos.createBot(actor, {
              name: `Sample bot ${sequence}`,
              description: "",
              instructions: "",
              notifyOnFinish: false,
            });
            const { threadId } = await resolveThreadTarget(prisma, actor, { botId: bot.id });
            chat = { botId: bot.id, threadId };
          }
          const { botId, threadId } = chat;
          const work = { spaceId: actor.spaceId, userId: actor.userId, botId, threadId };
          const task = await prisma.task.create({
            data: { ...work, prompt: "Inspect the sample", status: "completed" },
          });
          const run = await prisma.run.create({
            data: {
              ...work,
              taskId: task.id,
              status: "completed",
              trigger: "routine",
              completedAt: new Date(Date.UTC(2026, 0, 1, 0, sequence)),
              ...data,
            },
          });
          return { runId: run.id, botId, threadId };
        };
        const say = (run: { runId: string; threadId: string }, blocks: MessageBlock[]) =>
          prisma.message.create({
            data: {
              threadId: run.threadId,
              runId: run.runId,
              seq: ++sequence,
              role: "bot",
              blocks: blocks as object[],
            },
          });
        const pauseGoal = (run: { runId: string; botId: string; threadId: string }) =>
          prisma.goal.create({
            data: {
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId: run.botId,
              threadId: run.threadId,
              condition: "The sample is checked",
              setBy: "user",
              status: "paused",
              pauseReason: "turn_limit",
              evaluatedRunId: run.runId,
            },
          });

        const stuck = await saveRun({ endReason: "stuck" });
        const capped = await saveRun({ endReason: "tool_cap" });
        const spent = await saveRun({ endReason: "spend_limit" });
        const goalSpent = await saveRun({ endReason: "goal_spend_limit" });
        const empty = await saveRun({ endReason: "empty_reply" });
        const silent = await saveRun({ endReason: "silent_after_tools" });
        const plain = await saveRun({ endReason: "completed" });
        const previousRelease = await saveRun({});
        const newerRelease = await saveRun({ endReason: "something_new" });
        const skipped = await saveRun({ endReason: "completed" });
        await say(skipped, [expired(), expired(true)]);
        await say(skipped, [expired()]);
        const pickedUp = await saveRun({ endReason: "completed" });
        await say(pickedUp, [expired(true)]);
        const goal = await saveRun({ endReason: "empty_reply", trigger: "follow_up" });
        await pauseGoal(goal);
        // The card was posted and never read, so the run stays in the active list.
        const asking = await saveRun({ status: "waiting_input" });
        await say(asking, [{ kind: "ask", text: "Which one?", status: "pending" }]);
        await prisma.threadRead.create({
          data: {
            threadId: asking.threadId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            unread: true,
            lastReadSeq: 0,
          },
        });
        // Its card was read, so only an earlier finished run stands for the chat.
        const earlier = await saveRun({ endReason: "completed" });
        await saveRun({ status: "waiting_takeover" }, earlier);

        const outcomes = async (filter: "active" | "recent") =>
          new Map(
            (await listSpaceRuns(prisma, actor, filter)).map((run) => [run.runId, run.outcome]),
          );
        const recent = await outcomes("recent");
        const expected = [
          [stuck, { kind: "stuck" }],
          [capped, { kind: "tool_cap" }],
          [spent, { kind: "spend_limit" }],
          [goalSpent, { kind: "spend_limit" }],
          [empty, { kind: "no_reply" }],
          [silent, { kind: "no_reply" }],
          [plain, undefined],
          [previousRelease, undefined],
          [newerRelease, undefined],
          [skipped, { kind: "skipped", count: 2 }],
          [pickedUp, undefined],
          [goal, { kind: "goal_paused", pauseReason: "turn_limit" }],
          [earlier, { kind: "needs_takeover" }],
        ] as const;
        for (const [run, outcome] of expected) {
          expect(recent.has(run.runId)).toBe(true);
          expect(recent.get(run.runId)).toEqual(outcome);
        }
        expect(await outcomes("active")).toEqual(
          new Map([[asking.runId, { kind: "needs_input" }]]),
        );

        const routine = await prisma.routine.create({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            botId: stuck.botId,
            name: "Sample routine",
            prompt: "Inspect the sample",
            crons: ["0 3 * * *"],
            timezone: "UTC",
          },
        });
        await prisma.run.update({ where: { id: stuck.runId }, data: { routineId: routine.id } });
        const history = await listRoutineRuns(prisma, actor, routine.id);
        expect(history.runs.map((run) => run.outcome)).toEqual([{ kind: "stuck" }]);
      });
    } finally {
      await runAsSystem("clean test fixture", async () => {
        await prisma.space.delete({ where: { id: actor.spaceId } });
        await prisma.user.delete({ where: { id: actor.userId } });
      });
      await pool.end();
    }
  });
});
