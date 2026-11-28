import { expect, test } from "@playwright/test";
import { expectGuestClock, expectGuestZone, firstLineOf, openVM } from "./terminal";

// The page sends the browser's IANA zone to the guest along with the time.
// ruby.spec.ts checks every Ruby in a half-hour zone, and the unit tests the
// other fallbacks (tests/unit/strata-control.test.ts).

test.describe("in a zone with DST", () => {
  test.use({ timezoneId: "America/New_York" });

  test("the guest's date shows the browser's local time", async ({ page }) => {
    await openVM(page);
    await expectGuestZone(page);
    const abbreviation = await page.evaluate(
      () => new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts().find((p) => p.type === "timeZoneName")!.value,
    );
    // EST or EDT.
    expect(await firstLineOf(page, "date +%Z")).toBe(abbreviation);
    expect(await firstLineOf(page, "cat /etc/timezone")).toBe("America/New_York");
    // Unix time doesn't depend on the zone.
    await expectGuestClock(page);
  });
});

// A zone the guest has no file for, as from a browser with newer zone data
// than the image: the guest goes by the UTC offset the page sends with it.
test.describe("with a zone name the guest doesn't know", () => {
  // +04:00 all year.
  test.use({ timezoneId: "Asia/Dubai" });

  test("uses the matching Etc/GMT zone", async ({ page }) => {
    await page.addInitScript(() => {
      const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        return { ...resolvedOptions.call(this), timeZone: "Strata/Nowhere" };
      };
    });
    await openVM(page);
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("Strata/Nowhere");
    await expectGuestZone(page);
    expect(await firstLineOf(page, "cat /etc/timezone")).toBe("Etc/GMT-4");
    await expectGuestClock(page);
  });
});
