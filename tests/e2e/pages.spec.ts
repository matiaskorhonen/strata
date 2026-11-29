import { expect, test } from "@playwright/test";
import { loadVersions, rubyCommand } from "../../scripts/rubies.ts";

for (const { version, released, sha256, patches } of loadVersions()) {
  test(`the home page links to Ruby ${version}'s page, and its nav back home`, async ({ page }) => {
    await page.goto("./");
    const home = page.url();
    await page.getByRole("link", { name: rubyCommand(version), exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/rubies/${version.replaceAll(".", "\\.")}/$`));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Ruby ${version}`);

    const details = page.getByRole("region", { name: "Details" });
    await expect(details).toContainText(released);
    await expect(details).toContainText(sha256);
    await expect(page.getByRole("region", { name: "Notes" }).locator("p")).not.toHaveCount(0);
    await expect(page.getByRole("region", { name: "Patches" }).locator("article")).toHaveCount(patches.length);

    await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "home" }).click();
    await expect(page).toHaveURL(home);
  });
}
