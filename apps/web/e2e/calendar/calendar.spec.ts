import type { Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { AppCalendarEvent, AppCalendarSource } from "@rakazo/contracts";
import {
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  signup,
} from "../helpers/helpers";

const team = { source: "connector", connectorId: "calendar-server", calendarId: "team" } as const;
const noSupport = { recurrence: false, editOccurrence: false, removeSeries: false };
const connected: AppCalendarSource = {
  source: "connector",
  connectorId: team.connectorId,
  name: "Work",
  status: "ok",
  calendars: [
    { ref: team, name: "Team", writable: false, defaultVisible: true, supports: noSupport },
  ],
};

const signedOut: AppCalendarSource = {
  source: "connector",
  connectorId: "personal-server",
  name: "Personal",
  status: "needs_sign_in",
  calendars: [],
};

/** Today and tomorrow as this machine reads them, which is where the browser runs too. */
function localDay(offset: number) {
  const day = new Date();
  day.setDate(day.getDate() + offset);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

function connectedEvents(): AppCalendarEvent[] {
  return [
    {
      ref: { calendar: team, eventId: "offsite" },
      title: "Team offsite",
      timing: { allDay: true, start: localDay(1), end: localDay(3) },
      editable: false,
    },
  ];
}

/** Serves a connected calendar on top of the real answer, so events made on the page still show. */
async function addConnectedCalendar<T>(route: Route, edit: (body: { json: T }) => void) {
  const response = await route.fetch();
  const body = await response.json();
  edit(body);
  await route.fulfill({ response, json: body });
}

test("calendar shows own and connected events and creates one", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const stamp = Date.now();
  await signup(page, `calendar-${stamp}@rakazo.test`, "password12", "Calendar QA");
  await completeOnboarding(page);

  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = await openUserSettings(page, "labs");
  const calendarLab = settings.getByTestId("lab-calendar-toggle");
  await expect(calendarLab).not.toBeChecked();
  await calendarLab.click();
  await expect(calendarLab).toBeChecked();
  await settings.getByRole("button", { name: "Close user settings" }).click();
  await expect(settings).toBeHidden();

  // The rail opens the Space calendar, which links to the member's own.
  await page.getByTestId("app-rail").getByRole("link", { name: "Calendar" }).click();
  const myCalendar = page.getByRole("link", { name: "My calendar" });
  await expect(myCalendar).toBeVisible();
  await captureScreenshot(page, testInfo, "calendar-space");
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(myCalendar).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "New", exact: true })).toBeInViewport({ ratio: 1 });
  await captureScreenshot(page, testInfo, "calendar-space-phone");
  if (wide) await page.setViewportSize(wide);
  await myCalendar.click();
  await expect(page).toHaveURL(/\/app\/my-calendar$/);
  // Opening its address directly stays there too.
  await page.reload();
  const month = page.getByTestId("calendar-month");
  await expect(month).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect a calendar" })).toBeVisible();
  await captureScreenshot(page, testInfo, "calendar-own-only");

  await page.route("**/rpc/calendar/sources", (route) =>
    addConnectedCalendar<{ sources: AppCalendarSource[] }>(route, (body) => {
      body.json.sources.push(connected, signedOut);
    }),
  );
  await page.route("**/rpc/calendar/events", (route) =>
    addConnectedCalendar<{ events: AppCalendarEvent[]; sources: unknown[] }>(route, (body) => {
      const asked = route.request().postDataJSON() as { json: { calendars?: unknown[] } };
      if (!asked.json.calendars?.some((ref) => JSON.stringify(ref) === JSON.stringify(team)))
        return;
      body.json.events.push(...connectedEvents());
      body.json.sources.push({
        connectorId: team.connectorId,
        status: "ok",
        truncated: false,
        calendars: [{ calendarId: team.calendarId, writable: false }],
      });
    }),
  );

  await page.reload();
  await expect(month).toBeVisible();
  await expect(page.getByTestId("calendar-source-notices")).toContainText(
    "Personal is signed out.",
  );
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect a calendar" })).toHaveCount(0);
  const offsite = page.getByTestId("calendar-event").filter({ hasText: "Team offsite" }).first();
  await expect(offsite).toHaveAttribute("data-source", "connector");
  await expect(page.getByTestId("calendar-list")).toContainText("My calendar");
  await expect(page.getByTestId("calendar-list")).toContainText("Team");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  await page.getByRole("button", { name: "New event", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New event" });
  await dialog.getByLabel("Title").fill("Dentist");
  await captureScreenshot(page, testInfo, "calendar-new-event");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();
  const dentist = page.getByTestId("calendar-event").filter({ hasText: "Dentist" });
  await expect(dentist).toHaveAttribute("data-source", "own");
  await captureScreenshot(page, testInfo, "calendar-month");

  await dentist.click();
  const details = page.getByTestId("calendar-event-details");
  await expect(details).toContainText("Dentist");
  await expect(details.getByRole("button", { name: "Edit event" })).toBeVisible();
  await captureScreenshot(page, testInfo, "calendar-event-details");
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(dentist).toBeFocused();

  await offsite.click();
  await expect(details).toContainText("Team offsite");
  await expect(details.getByRole("button", { name: "Edit event" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await dentist.click();
  await details.getByRole("button", { name: "Edit event" }).click();
  const edit = page.getByRole("dialog", { name: "Edit event" });
  await edit.getByLabel("Title").fill("Dentist visit");
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  await expect(edit).toBeHidden();
  const visit = page.getByTestId("calendar-event").filter({ hasText: "Dentist visit" });
  await expect(visit).toBeVisible();
  await expect(visit).toBeFocused();

  // Pressing away from an open event only closes it; it does not start a new one.
  await visit.click();
  await expect(details).toBeVisible();
  // A week away and in this month, so it is on the grid whatever today is.
  const weekAway = Number(localDay(0).slice(8)) > 14 ? -7 : 7;
  // The open event covers the grid, so the press goes where a person would press, not to the cell.
  const away = await page.getByTestId(`calendar-day-${localDay(weekAway)}`).boundingBox();
  if (!away) throw new Error("The day a week away is not on screen");
  await page.mouse.click(away.x + 60, away.y + 90);
  await expect(details).toBeHidden();
  await expect(page.getByRole("dialog", { name: "New event" })).toHaveCount(0);

  await page.getByRole("combobox", { name: "Calendar view" }).click();
  await page.getByRole("option", { name: "Week", exact: true }).click();
  await expect(page.getByTestId("calendar-week")).toBeVisible();
  await expect(visit).toBeVisible();
  await expect(page.getByTestId("calendar-now")).toBeVisible();
  await captureScreenshot(page, testInfo, "calendar-week");

  await visit.click();
  await details.getByRole("button", { name: "Delete event" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete “Dentist visit”?" });
  await captureScreenshot(page, testInfo, "calendar-delete");
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(visit).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await expect(page.getByRole("button", { name: "New event", exact: true })).toBeInViewport();
  await captureScreenshot(page, testInfo, "calendar-week-phone");
  // A calendar read may still be on its way through a route above.
  await page.unrouteAll({ behavior: "wait" });
});
