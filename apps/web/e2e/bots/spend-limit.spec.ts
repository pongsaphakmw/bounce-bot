import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Bot, Routine } from "@rakazo/contracts";
import { asSystem, createDb, setGoal } from "@rakazo/db";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openBotPanel,
  openBotSettings,
  rpc,
  signup,
} from "../helpers/helpers";

const PHONE = { width: 390, height: 844 };

async function captureEverySize(page: Page, testInfo: TestInfo, name: string) {
  const desktop = page.viewportSize()!;
  for (const [size, viewport] of [
    ["desktop", desktop],
    ["phone", PHONE],
  ] as const) {
    await page.setViewportSize(viewport);
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.locator("body")).toHaveJSProperty("scrollWidth", viewport.width);
      await captureScreenshot(page, testInfo, `${name}-${size}-${theme}`);
    }
  }
  await page.setViewportSize(desktop);
}

test("a bot and its routine each take a spending limit for a run", async ({ page }, testInfo) => {
  await signup(page, `run-limit-${Date.now()}@rakazo.test`, "password12", "Run limit");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  await rpc<Routine>(page, "routines/create", {
    botId,
    name: "Morning digest",
    prompt: "Report new items from the feed.",
    crons: ["0 9 * * *"],
  });
  await page.reload();

  await openBotSettings(page);
  const botLimit = page.locator('input[id$="-run-limit"]');
  await botLimit.fill("2.50");
  await botLimit.press("Enter");
  await expect
    .poll(async () => (await rpc<Bot>(page, "bots/get", { botId })).runLimitCents)
    .toBe(250);
  await expect(botLimit).toHaveValue("2.50");
  await botLimit.scrollIntoViewIfNeeded();
  await captureEverySize(page, testInfo, "bot-run-limit");

  await openBotPanel(page);
  await page.getByRole("button", { name: /Morning digest/ }).click();
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const routineLimit = page.locator('input[id$="-limit"]').last();
  await routineLimit.fill("5");
  await routineLimit.blur();
  await captureEverySize(page, testInfo, "routine-run-limit");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(async () => (await rpc<Routine[]>(page, "routines/list", { botId }))[0]?.runLimitCents)
    .toBe(500);
});

test("a goal at its spending limit resumes with a higher one", async ({ page }, testInfo) => {
  await signup(page, `goal-limit-${Date.now()}@rakazo.test`, "password12", "Goal limit");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const me = await rpc<{ spaceId: string; userId: string }>(page, "me", {});
  const { prisma, pool } = createDb(process.env.DATABASE_URL!);
  const system = asSystem(prisma);
  try {
    const thread = await system.thread.findUniqueOrThrow({ where: { botId } });
    const { goal } = await system.$transaction((tx) =>
      setGoal(tx, {
        spaceId: me.spaceId,
        userId: me.userId,
        botId,
        threadId: thread.id,
        sourceMessageId: null,
        condition: "Every page of the docs site loads without errors",
        setBy: "user",
        maxTurns: 50,
        limitCents: 500,
      }),
    );
    await system.goal.update({
      where: { id: goal.id },
      data: { status: "paused", pauseReason: "spend_limit", turns: 4 },
    });

    await page.reload();
    const bar = page.getByTestId("goal-bar");
    await expect(bar).toContainText("Every page of the docs site");
    await captureEverySize(page, testInfo, "goal-limit-reached");
    await bar.getByRole("button", { name: "Resume goal" }).click();
    const limit = bar.getByRole("textbox");
    await expect(limit).toBeFocused();
    await captureEverySize(page, testInfo, "goal-limit-new");
    await limit.fill("5");
    await expect(bar.getByRole("button", { name: "Resume goal" })).toBeDisabled();
    await limit.fill("7.50");
    await limit.press("Enter");
    await expect
      .poll(() =>
        system.goal.findUnique({
          where: { id: goal.id },
          select: { limitCents: true, pauseReason: true },
        }),
      )
      .toEqual({ limitCents: 750, pauseReason: null });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
});
