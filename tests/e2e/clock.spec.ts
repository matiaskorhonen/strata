import { test } from "@playwright/test";
import { expectGuestClock, waitForPromptLine } from "./terminal";

// The saved state is taken with the guest's page cache dropped, so after a
// restore every file the guest opens comes over 9p from images/<name>/flat/.
// On a slow network the first command typed can then race the strata-control
// service, which also has to load `date` before it can set the clock.
test("the clock is set before the first command, even on a slow network", async ({ page }) => {
  await page.route("**/images/*/flat/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await page.goto("/vm/");
  await waitForPromptLine(page, 60_000);
  await page.locator("#terminal").click();
  await expectGuestClock(page);
});
