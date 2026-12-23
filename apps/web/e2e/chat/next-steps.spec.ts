import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("an edited step from a meeting is sent as it reads", async ({ page }, testInfo) => {
  await page.goto("/e2e/fixtures/gallery.html?embed&scenario=next-steps&theme=light");
  const card = page.getByTestId("next-steps-card");
  await expect(card.getByText("Started")).toBeVisible();
  await captureScreenshot(page, testInfo, "next-steps");

  // The gallery answers every call itself, so the call is read there.
  await page.evaluate(() => {
    window.fetch = async (input) => {
      const request = input as Request;
      document.body.dataset.sent = `${new URL(request.url).pathname} ${await request.clone().text()}`;
      return Response.json({ json: { ok: true } });
    };
  });
  const step = card.getByRole("listitem").nth(1);
  const messageId = await page
    .locator("[data-message-id]")
    .filter({ has: card })
    .getAttribute("data-message-id");
  await step.getByRole("button", { name: "Edit" }).click();
  await step.getByRole("textbox").fill("Book a room for 10 people");
  await captureScreenshot(page, testInfo, "next-steps-editing");
  await step.getByRole("button", { name: "Start" }).click();

  await expect(page.locator("body")).toHaveAttribute("data-sent", /./);
  const [path, body] = (await page.locator("body").getAttribute("data-sent"))!.split(/ (.*)/s);
  expect(path).toBe("/rpc/threads/startNextStep");
  expect(JSON.parse(body!).json).toEqual({
    botId: "bot-1",
    messageId,
    index: 1,
    text: "Book a room for 10 people",
  });
});
