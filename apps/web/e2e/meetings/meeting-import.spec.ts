import { expect, test } from "@playwright/test";
import { wavHeader } from "@rakazo/core";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("an imported sound file is transcribed and sent for a summary", async ({ page }, testInfo) => {
  // The offline harness has no speech provider.
  await page.route("**/rpc/aiConsent/status", (route) =>
    route.fulfill({ json: { json: { scope: "space", version: "1", recipients: [] } } }),
  );
  await page.route("**/api/voice/transcribe", (route) =>
    route.fulfill({ json: { text: "Sam will send the launch draft on Friday." } }),
  );
  await signup(page, `meeting-import-${Date.now()}@rakazo.test`, "password12", "Meeting Tester");
  await completeOnboarding(page);
  await page.getByRole("button", { name: "Meetings", exact: true }).click();
  await page.getByRole("button", { name: "Import a recording" }).click();

  const dialog = page.getByRole("dialog", { name: "Import a recording" });
  const bytes = 25 * 16_000;
  const sound = Buffer.alloc(44 + bytes, 8);
  sound.set(wavHeader(bytes, { sampleRate: 8000, channels: 1 }));
  await dialog
    .locator('input[type="file"]')
    .setInputFiles({ name: "launch-call.wav", mimeType: "audio/wav", buffer: sound });
  await expect(dialog.getByText("0:25")).toBeVisible();
  await captureScreenshot(page, testInfo, "meeting-import-chosen");
  await dialog.getByRole("button", { name: "Transcribe" }).click();

  await expect(dialog.getByText(/launch draft on Friday/)).toBeVisible();
  await expect(dialog.getByText("Imported from launch-call.wav")).toBeVisible();
  await captureScreenshot(page, testInfo, "meeting-import-review");
  await dialog.getByRole("button", { name: "Send transcript" }).click();
  await expect(dialog).toHaveCount(0);
  // The bot must know when the recording was made, not only when it was brought in.
  await expect(page.getByText(`Recording from`).first()).toContainText(
    String(new Date().getFullYear()),
  );
});
