import { expect, test } from "@playwright/test";
import type { MessageBlock } from "@rakazo/contracts";
import { asSystem, createDb, createThreadMessageInTransaction, setGoal } from "@rakazo/db";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

test("the bot panel lists its goal and its helpers' goals, each with its activity log", async ({
  page,
}, testInfo) => {
  await signup(page, `goals-${Date.now()}@rakazo.test`, "password12", "Goals");
  await completeOnboarding(page);
  const leadId = activeBotId(page);
  const me = await rpc<{ spaceId: string; userId: string }>(page, "me", {});
  const researcher = await rpc<{ id: string }>(page, "bots/create", {
    name: "Researcher",
    description: "",
    computerMode: "team",
  });
  const writer = await rpc<{ id: string }>(page, "bots/create", {
    name: "Writer",
    description: "",
    computerMode: "team",
  });

  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  const system = asSystem(prisma);
  try {
    // Bots the lead created; their goals show in its panel.
    await system.bot.updateMany({
      where: { id: { in: [researcher.id, writer.id] } },
      data: { parentBotId: leadId },
    });
    const seed = async (
      botId: string,
      condition: string,
      change: Parameters<typeof system.goal.update>[0]["data"],
    ) => {
      const thread = await system.thread.findUniqueOrThrow({ where: { botId } });
      const { goal } = await system.$transaction((tx) =>
        setGoal(tx, {
          spaceId: me.spaceId,
          userId: me.userId,
          botId,
          threadId: thread.id,
          sourceMessageId: null,
          condition,
          setBy: "user",
          maxTurns: 50,
        }),
      );
      await system.goal.update({ where: { id: goal.id }, data: change });
      return { goal, threadId: thread.id };
    };
    await seed(leadId, "Every page of the docs site loads without errors", {
      turns: 4,
      planDone: 2,
      planTotal: 5,
      planStep: "Check the pricing page links",
    });
    // Nothing has moved it for longer than a stall takes.
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const parts = [
      "Collect three sources for each claim in the report, ",
      "keep the summary to one page, ",
      "and have the report's tests pass",
    ] as const;
    const stuck = await seed(researcher.id, parts.join(""), {
      turns: 7,
      verifyCommand: "pnpm exec cite-check report/claims.md --min 3",
      lastReason: "Claims 4 and 7 still cite one source each.",
      createdAt: minutesAgo(40),
      updatedAt: minutesAgo(25),
    });
    const setEvent = await system.message.findFirstOrThrow({
      where: { threadId: stuck.threadId, role: "system" },
      orderBy: { seq: "desc" },
    });
    await system.message.update({
      where: { id: setEvent.id },
      data: { createdAt: minutesAgo(40) },
    });
    // Its seventh turn, which ended long enough ago to leave the goal stuck.
    const task = await system.task.create({
      data: {
        spaceId: me.spaceId,
        userId: me.userId,
        botId: researcher.id,
        threadId: stuck.threadId,
        prompt: "Keep working on the goal",
        status: "running",
      },
    });
    const turn = await system.run.create({
      data: {
        spaceId: me.spaceId,
        userId: me.userId,
        botId: researcher.id,
        threadId: stuck.threadId,
        taskId: task.id,
        trigger: "follow_up",
        status: "running",
        clientNonce: `goal:${stuck.goal.id}:7`,
      },
    });
    const shell = (command: string) => JSON.stringify({ command });
    const reply = await system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: stuck.threadId,
        botId: researcher.id,
        role: "bot",
        runId: turn.id,
        blocks: [
          {
            kind: "steps",
            steps: [
              {
                label: "Read file",
                tool: "read_file",
                count: 1,
                calls: [{ arguments: JSON.stringify({ path: "report/claims.md" }), result: "…" }],
                outcomes: { succeeded: 1 },
              },
              {
                label: "Shell",
                tool: "shell",
                count: 2,
                calls: [
                  {
                    arguments: shell("pnpm test --filter report"),
                    result: "2 failed",
                    failed: true,
                  },
                  { arguments: shell("pnpm exec cite-check report/claims.md"), result: "ok" },
                ],
                outcomes: { succeeded: 1, failed: 1 },
              },
            ],
          },
          { kind: "text", text: "Two claims still need a second source." },
        ] as MessageBlock[],
      }),
    );
    await system.run.update({
      where: { id: turn.id },
      data: { status: "completed", createdAt: minutesAgo(32), updatedAt: minutesAgo(30) },
    });
    // What the check after that turn found of each part.
    const shows = (call: number) => [{ kind: "call", messageId: reply.id, call }];
    await system.goal.update({
      where: { id: stuck.goal.id },
      data: {
        criteria: [
          { text: parts[0], met: false, evidence: shows(2) },
          { text: parts[1], met: true, evidence: shows(0) },
          { text: parts[2], met: false, evidence: [] },
        ],
        updatedAt: minutesAgo(25),
      },
    });
    await seed(writer.id, "Draft the launch notes from the merged changes", {
      status: "paused",
      pauseReason: "turn_limit",
      turns: 50,
    });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }

  await page.reload();
  await openBotPanel(page);
  const panel = page.getByTestId("bot-settings");
  // Copy may not be in the translation catalogs yet, so rows are read by their goals and states.
  // The bot's own goal first, then a stuck goal ahead of a paused one.
  await expect(panel.getByRole("listitem")).toHaveText(
    [/Every page of the docs site/, /Collect three sources/, /Draft the launch notes/],
    { timeout: 15_000 },
  );
  await expect(panel.locator('[data-state="waiting"]')).toContainText(
    "Every page of the docs site",
  );
  await expect(panel.locator('[data-state="stalled"]')).toContainText("Collect three sources");
  await expect(panel.locator('[data-state="paused"]')).toContainText("Draft the launch notes");
  await captureScreenshot(page, testInfo, "bot-goals-panel");

  // A row opens the goal's log; the commands a turn ran are data, so they show without catalogs.
  await panel.getByRole("button", { name: /Collect three sources/ }).click();
  const log = page.getByTestId("goal-activity");
  await expect(log).toContainText("pnpm test --filter report", { timeout: 15_000 });
  const turn = log.getByTestId("goal-activity-run");
  await expect(turn).toHaveCount(1);
  await expect(turn.locator("code", { hasText: "pnpm exec cite-check" })).toBeVisible();
  const criteria = log.getByTestId("goal-criteria").locator("> li");
  await expect(criteria).toHaveCount(3);
  await criteria.nth(1).getByRole("button").click();
  await expect(criteria.nth(1).getByText("report/claims.md")).toBeVisible();
  await expect(criteria.nth(2).getByRole("button")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "goal-activity-modal");

  await log.getByTestId("goal-open-chat").click();
  await expect(page).toHaveURL(new RegExp(`/app/${researcher.id}`));
});
