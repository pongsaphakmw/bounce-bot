import { randomUUID } from "node:crypto";
import type { HistoryToolStep, MessageBlock } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { rewordGoal } from "@rakazo/db";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { WORK_PLAN_TOOL } from "../tasks/work-plan.js";
import type { GoalDeps } from "./goal-advance.js";
import { advanceGoal } from "./goal-advance.js";
import type { Judged } from "./goal-chat.test-support.js";
import { call, goalChat, goalDeps, judge } from "./goal-chat.test-support.js";
import { goalCriteria } from "./goal-criteria.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

const ran = (command: string, result: string): HistoryToolStep =>
  call("shell", { command }, result);

describePostgres("a goal is checked criterion by criterion (PostgreSQL)", () => {
  const { chat, message, goal, endedRun, stored, queuedRuns } = goalChat(url!);
  let deps: GoalDeps;
  /** What the judge answers next. */
  let answer: () => string | Promise<string>;
  let prompts: string[];
  beforeEach(() => {
    prompts = [];
    deps = goalDeps(chat.system, (request) => {
      prompts.push(request.prompt);
      return answer();
    });
  });

  const PARTS = ["the tests pass, ", "the linter is clean, ", "and the notes are sent"];
  const CONDITION = PARTS.join("");
  const three = (turns?: number) => goal(turns ? { turns } : {}, undefined, undefined, CONDITION);
  /** What a check says of each part, first cutting the condition or not. */
  const parts = (found: (Omit<Judged, "starts" | "number"> | undefined)[], cut = false) =>
    judge(
      found.flatMap((one, index) =>
        one
          ? [{ ...(cut ? { starts: PARTS[index]!.trim() } : { number: index + 1 }), ...one }]
          : [],
      ),
      { reason: "The notes are not sent." },
    );
  const criteria = async (goalId: string) => {
    const row = await stored(goalId);
    return row && goalCriteria(row);
  };
  const met = async (goalId: string) => (await criteria(goalId))?.map((one) => one.met);
  /** The label the judge's last prompt gave the first labeled line with `text`. */
  const label = (text: string) => {
    const labeled = prompts.at(-1)!.matchAll(/^(?:<\w+>)?\[(\w+)\] (.*)$/gm);
    return [...labeled].find(([, , line]) => line!.includes(text))?.[1];
  };
  /** Checks the goal after `run`, with an answer that may read the prompt it answers. */
  const check = async (goalId: string, runId: string, says: () => string) => {
    answer = says;
    await advanceGoal(deps, goalId, runId);
  };

  /** Another member of the Space; their rows go with them when the test ends. */
  const otherMember = async () => {
    const id = randomUUID();
    await chat.system.user.create({
      data: { id, name: "Member", email: `goal-${id}@rakazo.test` },
    });
    onTestFinished(async () => {
      await chat.system.run.deleteMany({ where: { threadId: chat.identity.threadId } });
      await chat.system.user.delete({ where: { id } });
    });
    return id;
  };

  it("goes on while one of three is missing, and names only that one to the next turn", async () => {
    // A goal that was already under way when criteria came has none yet.
    const set = await three(3);
    const run = await endedRun({
      calls: [ran("pnpm test", "12 passed"), ran("pnpm lint", "no problems")],
    });

    await check(set.id, run.id, () =>
      parts(
        [
          { met: true, evidence: [label("12 passed")!] },
          { met: true, evidence: [label("no problems")!] },
          { met: false, evidence: [] },
        ],
        true,
      ),
    );

    expect(await stored(set.id)).toMatchObject({
      status: "active",
      turns: 4,
      lastReason: "The notes are not sent.",
    });
    expect((await criteria(set.id))?.map(({ text, met: found }) => [text, found])).toEqual([
      [PARTS[0], true],
      [PARTS[1], true],
      [PARTS[2], false],
    ]);
    const [next] = await queuedRuns();
    expect(next!.task.prompt).toContain("<open>\n- and the notes are sent</open>");
  });

  it("ends only once each has something that shows it, not the bot's word or an invented pointer", async () => {
    const set = await three();
    const claims = {
      reply: "All done: the tests pass, the linter is clean, the notes are sent.",
    };
    const plan = call(WORK_PLAN_TOOL, { steps: [{ text: "send notes", done: true }] }, "1 of 1");
    const shows = [ran("pnpm test", "12 passed"), ran("pnpm lint", "no problems")];

    await check(set.id, (await endedRun({ ...claims, calls: [...shows, plan] })).id, () => {
      expect(label("All done")).toMatch(/^r/);
      expect(label("1 of 1")).toBeUndefined();
      return parts(
        [
          { met: true, evidence: [`[${label("12 passed")}]`] },
          { met: true, evidence: [] },
          { met: true, evidence: ["99", "Bot", label("All done")!] },
        ],
        true,
      );
    });
    expect(await met(set.id)).toEqual([true, false, false]);
    // The judge called it all done, which would mislead the next turn.
    expect(await stored(set.id)).toMatchObject({ status: "active", lastReason: null });

    const sent = [call("send_email", { subject: "Notes" }, "delivered")];
    await check(set.id, (await endedRun({ calls: sent })).id, () =>
      parts([
        { met: true },
        { met: true, evidence: Number(label("no problems")) as never },
        { met: true, evidence: [label("delivered")!] },
      ]),
    );
    expect(await stored(set.id)).toBeNull();
  });

  it("keeps what showed a part after the conversation has outgrown it, and can take it back", async () => {
    const set = await three();
    await check(set.id, (await endedRun({ calls: [ran("pnpm test", "12 passed")] })).id, () =>
      parts([{ met: true, evidence: [label("12 passed")!] }, { met: false }, { met: false }], true),
    );
    // More messages than are read back, and more text than the judge is shown.
    for (let index = 0; index < 125; index += 1)
      await message("bot", [{ kind: "text", text: "word ".repeat(100) }]);

    await check(set.id, (await endedRun()).id, () => {
      const [, kept] = /<kept_evidence>(.*?)<\/kept_evidence>/s.exec(prompts.at(-1)!)!;
      expect(kept).toContain("12 passed");
      expect(prompts.at(-1)!.split("12 passed")).toHaveLength(2);
      expect(prompts.at(-1)).toContain(`1. (met, shown by [${label("12 passed")}]) the tests`);
      return parts([{ met: true }, { met: false }, { met: false }]);
    });
    expect(await met(set.id)).toEqual([true, false, false]);

    await check(set.id, (await endedRun({ calls: [ran("pnpm test", "3 failed")] })).id, () =>
      parts([{ met: false }, { met: false }, { met: false }]),
    );
    expect((await criteria(set.id))?.[0]).toMatchObject({ met: false, evidence: [] });
  });

  it("opens a part whose proof left the chat, or that the answer left out", async () => {
    const set = await three();
    const run = await endedRun({
      calls: [ran("pnpm test", "12 passed"), ran("pnpm lint", "no problems")],
    });
    await check(set.id, run.id, () =>
      parts(
        [
          { met: true, evidence: [label("12 passed")!] },
          { met: true, evidence: [label("no problems")!] },
          { met: false },
        ],
        true,
      ),
    );
    await check(set.id, (await endedRun()).id, () =>
      parts([{ met: true }, undefined, { met: false }]),
    );
    expect(await met(set.id)).toEqual([true, false, false]);

    await chat.system.message.deleteMany({ where: { runId: run.id } });
    await check(set.id, (await endedRun()).id, () =>
      parts([{ met: true }, { met: true }, { met: true }]),
    );
    expect(await met(set.id)).toEqual([false, false, false]);
  });

  it("cuts a changed condition anew, and never ends it on an answer about the old one", async () => {
    const set = await goal({}, undefined, 500, CONDITION);
    const reword = (condition: string) =>
      chat.system.$transaction((tx) =>
        rewordGoal(tx, set, { sourceMessageId: set.sourceMessageId, condition }),
      );
    const all = () => {
      const evidence = [label("12 passed")!];
      return parts([{ met: true, evidence }, { met: true, evidence }, { met: false }], true);
    };
    const tested = { calls: [ran("pnpm test", "12 passed")] };
    await check(set.id, (await endedRun(tested)).id, all);
    expect(await met(set.id)).toEqual([true, true, false]);

    await reword("the tests pass");
    expect(await criteria(set.id)).toBeNull();
    const run = await endedRun(tested);
    const late = deferred<string>();
    answer = () => late.promise;
    const checking = advanceGoal(deps, set.id, run.id);
    await expect.poll(() => prompts.length).toBe(2);
    await reword("the tests pass twice");
    late.resolve(judge([{ starts: "the tests", met: true, evidence: [label("12 passed")!] }]));
    await checking;

    expect(await stored(set.id)).toMatchObject({ status: "active", lastReason: null });
    expect(await criteria(set.id)).toBeNull();
  });

  it("takes no proof from another member's turn or message", async () => {
    const userId = await otherMember();
    const set = await three();
    await endedRun({ userId, calls: [ran("cat inbox", "PRIVATE-TO-MEMBER")] });
    const said = await message("user", [{ kind: "text", text: "The notes are sent, I checked." }]);
    await chat.system.message.update({ where: { id: said.id }, data: { authorUserId: userId } });
    await message("user", [{ kind: "text", text: "I ran the tests, all fine." }]);

    await check(set.id, (await endedRun()).id, () => {
      expect(prompts.at(-1)).not.toContain("PRIVATE-TO-MEMBER");
      expect(label("The notes are sent, I checked.")).toBeUndefined();
      return parts(
        [{ met: true, evidence: [label("all fine")!] }, { met: false }, { met: false }],
        true,
      );
    });

    expect(await met(set.id)).toEqual([true, false, false]);
  });

  it("takes the owner's answer to the bot's question as their word", async () => {
    const set = await three();
    const run = await endedRun();
    const card: MessageBlock = {
      kind: "ask",
      text: "Are the notes sent?",
      status: "answered",
      answer: "yes",
      actions: [{ id: "yes", label: "Yes, they arrived" }],
    };
    await message("bot", [card], run.id);

    await check(set.id, run.id, () =>
      parts(
        [{ met: false }, { met: false }, { met: true, evidence: [label("they arrived")!] }],
        true,
      ),
    );

    expect(await met(set.id)).toEqual([false, false, true]);
    // Blocked with nothing said of the parts: they stand as they were.
    await check(set.id, (await endedRun()).id, () =>
      judge([], { blocked: "needs_user", reason: "Which tests?" }),
    );
    expect(await stored(set.id)).toMatchObject({
      status: "paused",
      pauseReason: "waiting_on_you",
      lastReason: "Which tests?",
    });
    expect(await met(set.id)).toEqual([false, false, true]);
  });

  it("reads an answer cut off before its end as no answer", async () => {
    const set = await three();
    const whole = parts([{ met: true, evidence: ["1"] }, { met: false }, { met: false }], true);
    const { id } = await endedRun();

    await expect(check(set.id, id, () => whole.slice(0, whole.indexOf("}") + 1))).rejects.toThrow(
      "no verdict",
    );

    expect(await stored(set.id)).toMatchObject({ status: "active", criteria: null });
  });

  /** A goal whose result is a file and an answer in the chat, the second asked for as text. */
  const CHAT_PARTS = ["the report is saved, ", "and you have summed it up here"];
  const summed = (found: Omit<Judged, "starts" | "number">[], cut = false) =>
    judge(
      found.map((one, index) => ({
        ...(cut
          ? { starts: CHAT_PARTS[index]!.trim(), in_chat: index === 1 }
          : { number: index + 1 }),
        ...one,
      })),
    );

  it("takes a reply as the result where text in the chat was asked for, and nowhere else", async () => {
    const set = await goal({}, undefined, undefined, CHAT_PARTS.join(""));
    const reply = "Saved the report. In short: supplier B is cheapest.";
    await check(set.id, (await endedRun({ reply })).id, () => {
      const evidence = [label("supplier B")!];
      return summed(
        [
          { met: true, evidence },
          { met: true, evidence },
        ],
        true,
      );
    });
    expect(await met(set.id)).toEqual([false, true]);
    expect((await criteria(set.id))?.[0]?.evidence).toEqual([]);

    // The cut settled which part asks for text: a later answer cannot say so of another.
    await check(set.id, (await endedRun({ reply })).id, () => {
      expect(prompts.at(-1)).toMatch(/2\. \(met, shown by \[r\d+\], asks for text in the chat\)/);
      return summed([
        { met: true, in_chat: true, evidence: [label("supplier B")!] },
        { met: true },
      ]);
    });
    expect(await met(set.id)).toEqual([false, true]);

    const saved = [call("write_file", { path: "report.md" }, "written")];
    await check(set.id, (await endedRun({ calls: saved })).id, () =>
      summed([{ met: true, evidence: [label("written")!] }, { met: true }]),
    );
    expect(await stored(set.id)).toBeNull();
  });

  it("labels no reply of steps alone, nor another member's", async () => {
    const set = await goal({}, undefined, undefined, "sum up the report here");
    const member = await otherMember();
    await endedRun({ reply: "In short: supplier A.", userId: member });
    await endedRun({ reply: null, calls: [ran("cat report.md", "supplier C")] });

    await check(set.id, (await endedRun({ reply: "Reading on." })).id, () => {
      const replies = [...prompts.at(-1)!.matchAll(/^(?:<\w+>)?\[r\d+\] (.*)$/gm)];
      expect(replies.map(([, line]) => line)).toEqual([expect.stringContaining("Bot:")]);
      expect(label("supplier A")).toBeUndefined();
      return judge([{ starts: "sum up", in_chat: true, met: false }]);
    });

    expect(await stored(set.id)).toMatchObject({ status: "active" });
  });

  it("reads criteria stored before replies counted as asking for no text", async () => {
    const set = await three();
    await chat.system.goal.update({
      where: { id: set.id },
      data: { criteria: PARTS.map((text) => ({ text, met: false, evidence: [] })) },
    });

    await check(set.id, (await endedRun({ reply: "All of it is done." })).id, () => {
      const evidence = [label("All of it")!];
      return parts([
        { met: true, evidence },
        { met: true, evidence },
        { met: true, evidence },
      ]);
    });

    expect(await met(set.id)).toEqual([false, false, false]);
  });

  it("waits for its owner after three turns the judge calls done and cannot show", async () => {
    const set = await three();
    const done = (cut: boolean) => () => parts([{ met: true }, { met: true }, { met: true }], cut);
    const tested = { calls: [ran("pnpm test", "12 passed")] };
    await check(set.id, (await endedRun(tested)).id, done(true));
    await check(set.id, (await endedRun(tested)).id, done(false));
    expect(await stored(set.id)).toMatchObject({ status: "active", idleTurns: 2 });
    // A part the judge finds open is work left, so the count starts over.
    await check(set.id, (await endedRun(tested)).id, () =>
      parts([{ met: true }, { met: true }, { met: false }]),
    );
    expect(await stored(set.id)).toMatchObject({ status: "active", idleTurns: 0 });

    for (let turn = 0; turn < 3; turn += 1)
      await check(set.id, (await endedRun(tested)).id, done(false));

    expect(await stored(set.id)).toMatchObject({
      status: "paused",
      pauseReason: "waiting_on_you",
    });
  });
});
