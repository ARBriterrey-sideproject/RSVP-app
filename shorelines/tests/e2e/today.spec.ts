import { test, expect, type Page } from "@playwright/test";
import { freshPhone, verifyPhone } from "./helpers";

/**
 * `/today` before the wedding weekend opens.
 *
 * The bug this covers: the Today tab was rendered all year but pointed at `/`,
 * so tapping it returned the guest to the invite landing they'd just left.
 * Test one is that round trip, and it runs under both Playwright projects —
 * the desktop top nav and the mobile bottom bar are two separate `<nav>`s in
 * the same DOM, one `display:none` at any width, so the role query resolves to
 * whichever one this viewport actually exposes.
 *
 * Everything else here asserts the light screen's two states, which differ by
 * one thing only: whether the guest's `rsvps/{uid}` document exists.
 */

const GUEST_NAME = "Marin Tideward";

test.describe("the Today tab before the wedding", () => {
  test("lands on the pre-wedding screen, not the invite landing", async ({
    page,
  }) => {
    // From /schedule, not /rsvp: AppShell only renders the tab bar for screens
    // that pass a `tab`, and the RSVP wizard deliberately passes none until
    // its "done" screen.
    await page.goto("/schedule?tier=f");

    await page.getByRole("link", { name: "Today" }).click();

    await expect(page).toHaveURL(/\/today\?tier=f/);
    await expect(page.getByText(/days to go|One day to go|It begins today/)).toBeVisible();
    // The old behaviour: `/`'s primary CTA. Its absence is the fix.
    await expect(
      page.getByRole("link", { name: "RSVP for your family" })
    ).not.toBeAttached();
  });

  test("a guest who has not replied is nudged to reply", async ({ page }) => {
    await page.goto("/today?tier=f");

    await expect(page.getByText("We haven't heard from you yet.")).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole("link", { name: "Reply now" }).click();
    await expect(page).toHaveURL(/\/rsvp\?tier=f/);
    await expect(
      page.getByRole("heading", { name: "Your mobile number" })
    ).toBeVisible({ timeout: 15_000 });
  });

  // `/today` no longer lists the days — that was a card-for-card restatement
  // of `/schedule`, so it went. The tier filter itself still needs covering,
  // and `/schedule` is now the only screen that renders it. Asserted by event
  // name rather than a testid: `ScheduleScreen` has none, and adding one for
  // a test is the wrong trade when the names are stable copy.
  test("the reception-only tier sees one day", async ({ page }) => {
    await page.goto("/schedule?tier=r");

    await expect(page.getByText("Reception").first()).toBeVisible({
      timeout: 15_000,
    });
    for (const absent of ["Engagement", "Mehendi", "Haldi", "Sangeet"]) {
      await expect(page.getByText(absent)).not.toBeAttached();
    }
  });

  test("a guest who replied sees their own days, and the declined one is gone", async ({
    page,
  }) => {
    await page.goto("/rsvp?tier=f");
    await verifyPhone(page, freshPhone());

    await expect(page.getByRole("heading", { name: "Which days?" })).toBeVisible({
      timeout: 15_000,
    });

    // Every event starts on; turning the first one off is the whole point —
    // the pre-wedding screen must show what they said yes to, not what their
    // tier allows.
    await page.getByRole("button", { name: /\d{1,2}:\d{2}/ }).first().click();

    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByLabel("Your full name").fill(GUEST_NAME);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: "Send RSVP" }).click();

    await expect(page.getByRole("heading", { name: /See you in/ })).toBeVisible({
      timeout: 15_000,
    });

    await page.goto("/today?tier=f");

    // The name comes off the stored reply, not the link.
    await expect(page.getByText(`For ${GUEST_NAME}`)).toBeVisible({
      timeout: 15_000,
    });
    // The declined event dropping out is now visible only here, in the reply
    // card's count — the list that used to prove it went with `/schedule`'s
    // duplicate. Five, not six: the Mehendi ships hidden (`hiddenEventIds` in
    // wedding.config.ts) until the couple confirm it.
    await expect(page.getByText("4 of 5 events")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Change my reply" })
    ).toBeVisible();
  });
});

test.describe("the schedule's event cards", () => {
  // Production's dress-colour redesign and the event briefing sheet landed on
  // separate branches and both live on every card. A merge that kept only one
  // would still render a schedule, so this pins both.
  test("schedule row keeps dress colours and the info button", async ({
    page,
  }) => {
    await page.goto("/schedule?tier=f");

    const haldi = page
      .locator(".rounded-card")
      .filter({ has: page.getByText("Haldi", { exact: true }) })
      .first();
    await expect(haldi).toBeVisible({ timeout: 15_000 });
    await expect(haldi.getByText("See colours")).toBeVisible();
    await expect(
      haldi.getByRole("button", { name: "About this event" })
    ).toBeVisible();
  });

  test("every visible event opens its briefing", async ({ page }) => {
    await page.goto("/schedule?tier=f");

    const trigger = page.getByRole("button", { name: "About this event" });
    // Five, not six: the Mehendi ships hidden until the couple confirm it.
    await expect(trigger).toHaveCount(5, { timeout: 15_000 });

    for (let i = 0; i < 5; i++) {
      await trigger.first().click();
      await expect(page.getByText("What it is")).toBeVisible();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.getByText("What it is")).toBeHidden();
    }
  });
});

test.describe("/today after the Track A cleanup", () => {
  // The venue card is the pre-wedding screen's; inside the window the screen
  // is the live one, which has its own "Up next" card and a directions button.
  // Neither lists the days any more — that is `/schedule`'s job.
  test("before the wedding: venue card, no events list", async ({
    page,
  }) => {
    await page.goto("/today?tier=f");

    await expect(page.getByText("Getting there")).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("link", { name: /Get directions/ })
    ).toBeVisible();
    await expect(page.getByTestId("upcoming-event")).toHaveCount(0);
    await expect(page.getByText("Your days with us")).not.toBeAttached();
  });

  test("inside the wedding window: no events list", async ({ page }) => {
    await page.goto("/today?tier=f&asOf=2026-12-29T11:00:00%2B05:30");

    await expect(page.getByText("Up next")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("upcoming-event")).toHaveCount(0);
    await expect(page.getByText("Your days with us")).not.toBeAttached();
  });

  // The Up next card's actions are Polls and Song requests now; directions
  // and the schedule link are gone from it.
  test("the Up next card offers Polls and Song requests", async ({ page }) => {
    // 11:00 on the 29th: the Sangeet is tonight, so song requests are open.
    await page.goto("/today?tier=f&asOf=2026-12-29T11:00:00%2B05:30");

    const polls = page.getByRole("link", { name: "Polls", exact: true });
    await expect(polls).toBeVisible({ timeout: 15_000 });
    await expect(polls).toHaveAttribute("href", "/polls?tier=f");
    await expect(page.getByRole("link", { name: /Get directions/ })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /View schedule/ })).toHaveCount(0);

    // Opens the existing song UI: for a guest with no verified reply that is
    // the RSVP prompt, scrolled into view.
    await page.getByRole("button", { name: "Song requests", exact: true }).click();
    await expect(
      page.getByText("Confirm your RSVP first, then you can request a song.")
    ).toBeInViewport();
  });

  test("Song requests is not offered once the Sangeet's requests have closed", async ({
    page,
  }) => {
    // The 30th: the Sangeet is over, so the song UI (and its button) is gone.
    await page.goto("/today?tier=f&asOf=2026-12-30T08:00:00%2B05:30");
    await expect(page.getByRole("link", { name: "Polls", exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("button", { name: "Song requests", exact: true })
    ).toHaveCount(0);
  });
});

// The song banner used to offer its form to anyone, and a guest with no
// verified reply only learnt otherwise from the server's English refusal.
test.describe("song requests inside the wedding window", () => {
  const LIVE = "/today?tier=f&asOf=2026-12-29T11:00:00%2B05:30";
  const RSVP_FIRST = "Confirm your RSVP first, then you can request a song.";

  /** From "Which days?" through to a stored reply. */
  async function sendReply(page: Page) {
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByLabel("Your full name").fill(GUEST_NAME);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: "Send RSVP" }).click();
    await expect(page.getByRole("heading", { name: /See you in/ })).toBeVisible({
      timeout: 15_000,
    });
  }

  test("offers neither the form nor the prompt while the reply is being read", async ({
    page,
  }) => {
    await page.goto("/rsvp?tier=f");
    await verifyPhone(page, freshPhone());
    await expect(page.getByRole("heading", { name: "Which days?" })).toBeVisible({
      timeout: 15_000,
    });
    await sendReply(page);

    // Hold the browser's Firestore traffic, so the lookup cannot settle until
    // released.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const readStarted = new Promise<void>((resolve) => (started = resolve));
    await page.route("**/google.firestore.v1.Firestore/**", async (route) => {
      started();
      await released;
      await route.continue();
    });

    await page.goto(LIVE);
    await readStarted;
    await expect(page.getByText(RSVP_FIRST)).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Go to RSVP" })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /See the queue/ })
    ).toHaveCount(0);
    // Still loading, so the three above were not read off a settled screen.
    await expect(page.locator('[aria-busy="true"]')).toBeVisible();

    release();
    await expect(
      page.getByRole("button", { name: /See the queue/ })
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(RSVP_FIRST)).toHaveCount(0);
  });

  test("points to the RSVP until there is a verified reply", async ({
    page,
  }) => {
    // Signed out.
    await page.goto(LIVE);
    await expect(page.getByText(RSVP_FIRST)).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByRole("button", { name: /See the queue/ })
    ).not.toBeAttached();
    await page.getByRole("link", { name: "Go to RSVP" }).click();
    await expect(page).toHaveURL(/\/rsvp\?tier=f/);

    // Verified, but nothing sent yet.
    await verifyPhone(page, freshPhone());
    await expect(page.getByRole("heading", { name: "Which days?" })).toBeVisible({
      timeout: 15_000,
    });
    await page.goto(LIVE);
    await expect(page.getByText(RSVP_FIRST)).toBeVisible({ timeout: 15_000 });

    // Replied: the form is there and the server accepts the request.
    await page.goto("/rsvp?tier=f");
    await sendReply(page);

    await page.goto(LIVE);
    // The Up next card's button opens the queue already expanded.
    await page.getByRole("button", { name: "Song requests", exact: true }).click({
      timeout: 15_000,
    });
    await expect(page.getByRole("button", { name: /See the queue|Close/ })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    await expect(page.getByText(RSVP_FIRST)).not.toBeAttached();
    // No real iTunes lookup from the test: a failed search still lets the
    // guest send the title as typed.
    await page.route("**/itunes.apple.com/**", (route) => route.abort());
    // A title of its own: both projects share one emulator, and a repeat
    // title merges into the queued song instead of reading "Sent".
    await page
      .getByLabel("Search a song or artist")
      .fill(`Tide Song ${test.info().project.name} ${Date.now().toString(36)}`);
    await page.getByRole("button", { name: /as typed/ }).click();
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.getByText("Sent — thanks!")).toBeVisible({
      timeout: 15_000,
    });
  });
});

test.describe("memories before the wedding", () => {
  test("the composer is reachable, not locked behind the event window", async ({
    page,
  }) => {
    await page.goto("/today?tier=f");
    // "Leave a message" is now a morph surface, collapsed by default — the
    // link lives inside it, so the card has to be opened first.
    await page.getByRole("button", { name: /Leave a message/ }).click();
    await page.getByRole("link", { name: "Write one" }).click();

    await expect(page).toHaveURL(/\/memories\?tier=f/);
    // The gate that used to stand here rendered EventModeLocked instead.
    await expect(page.getByRole("textbox")).toBeVisible({ timeout: 15_000 });
  });
});

// The weather card asks about the venue on the day being viewed. With ?asOf=
// on an event day that is that day's forecast, not the weather outside now.
test.describe("weather on an event day", () => {
  const DAY = "/today?tier=f&asOf=2026-12-29T11:00:00%2B05:30";

  test("asks Open-Meteo for the venue's forecast for that date", async ({ page }) => {
    const requests: URL[] = [];
    await page.route("**/api.open-meteo.com/**", async (route) => {
      requests.push(new URL(route.request().url()));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          daily: {
            time: ["2026-12-29"],
            weather_code: [1],
            temperature_2m_max: [27.6],
            apparent_temperature_max: [30.2],
            wind_speed_10m_max: [14.4],
            wind_direction_10m_dominant: [135],
            sunset: ["2026-12-29T17:12"],
          },
        }),
      });
    });
    await page.goto(DAY);

    await expect(page.getByText("Day's high")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("28°")).toBeVisible();
    const url = requests.at(-1)!;
    expect(url.searchParams.get("start_date")).toBe("2026-12-29");
    expect(url.searchParams.get("end_date")).toBe("2026-12-29");
    // The venue (OTDC Panthanivas), not the town centre.
    expect(url.searchParams.get("latitude")).toBe("19.2590");
    expect(url.searchParams.get("longitude")).toBe("84.9070");
    // "Current" conditions only if the 29th is really today.
    const realToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    expect(url.searchParams.has("current")).toBe(realToday === "2026-12-29");
  });

  test("hides the card when the forecast can't be had", async ({ page }) => {
    await page.route("**/api.open-meteo.com/**", (route) => route.abort());
    await page.goto(DAY);
    await expect(page.getByText("Up next")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Feels like")).toHaveCount(0);
  });
});
