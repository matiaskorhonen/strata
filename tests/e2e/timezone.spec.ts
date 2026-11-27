import { expect, test } from "@playwright/test";
import { loadVersions, rubyCommand, shellQuote } from "../../scripts/rubies.mjs";
import { browserOffset, expectGuestClock, expectGuestZone, firstLineOf, waitForPromptLine } from "./terminal";

// The page sends the browser's IANA zone to the guest along with the time.
// Kolkata has a half-hour offset and no DST; New York has DST, so its
// abbreviation changes through the year.
for (const timezoneId of ["Asia/Kolkata", "America/New_York"]) {
  test.describe(`in ${timezoneId}`, () => {
    test.use({ timezoneId });

    test("the guest's date and every Ruby show the browser's local time", async ({ page }) => {
      await page.goto("/");
      await waitForPromptLine(page, 60_000);
      await page.locator("#terminal").click();

      await expectGuestZone(page);
      const abbreviation = await page.evaluate(
        () => new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts().find((p) => p.type === "timeZoneName")!.value,
      );
      // Chromium names Kolkata "GMT+5:30" rather than IST; New York is EST or EDT.
      if (/^[A-Z]{3,4}$/.test(abbreviation)) expect(await firstLineOf(page, "date +%Z")).toBe(abbreviation);
      // What the browser reports, which may be an older name for the zone:
      // Chromium says Asia/Calcutta. tzdata knows both.
      const reported = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      expect(await firstLineOf(page, "cat /etc/timezone")).toBe(reported);
      // Unix time doesn't depend on the zone.
      await expectGuestClock(page);

      const offset = await browserOffset(page);
      for (const { version, checks } of loadVersions()) {
        const out = await firstLineOf(page, `${rubyCommand(version)} -e ${shellQuote(checks.localOffset)}`);
        expect(out, rubyCommand(version)).toBe(offset);
      }
    });
  });
}
