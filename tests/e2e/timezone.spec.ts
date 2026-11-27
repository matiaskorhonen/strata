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
      await page.goto("/vm/");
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

// A zone the guest has no file for, as from a browser with newer zone data
// than the image: the guest goes by the UTC offset the page sends with it.
const UNKNOWN_ZONE = "Strata/Nowhere";
const reportUnknownZone = () => {
  const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
  Intl.DateTimeFormat.prototype.resolvedOptions = function () {
    return { ...resolvedOptions.call(this), timeZone: "Strata/Nowhere" };
  };
};

test.describe("with a zone name the guest doesn't know", () => {
  test.describe("at a whole-hour offset", () => {
    // +04:00 all year.
    test.use({ timezoneId: "Asia/Dubai" });

    test("uses the matching Etc/GMT zone", async ({ page }) => {
      await page.addInitScript(reportUnknownZone);
      await page.goto("/vm/");
      await waitForPromptLine(page, 60_000);
      expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(UNKNOWN_ZONE);
      await page.locator("#terminal").click();
      await expectGuestZone(page);
      expect(await firstLineOf(page, "cat /etc/timezone")).toBe("Etc/GMT-4");
      await expectGuestClock(page);
    });
  });

  test.describe("at a half-hour offset", () => {
    // There are no Etc zones for fractions of an hour.
    test.use({ timezoneId: "Asia/Kolkata" });

    test("stays in UTC", async ({ page }) => {
      await page.addInitScript(reportUnknownZone);
      await page.goto("/vm/");
      await waitForPromptLine(page, 60_000);
      await page.locator("#terminal").click();
      expect(await firstLineOf(page, "date +%z")).toBe("+0000");
      expect(await firstLineOf(page, "cat /etc/timezone")).toBe("UTC");
      await expectGuestClock(page);
    });
  });
});
