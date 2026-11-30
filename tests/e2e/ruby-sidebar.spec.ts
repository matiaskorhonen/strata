import { expect, type Page, test } from "@playwright/test";
import { loadVersions, rubyCommand } from "../../scripts/rubies.ts";
import { openVM, run } from "./terminal";

// Boot once and run every test against the same shell.
test.describe.configure({ mode: "serial" });
let page: Page;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  page = await browser.newPage({ viewport: { width: 1400, height: 800 } });
  page.on("pageerror", (err) => console.error("page error:", err));
  await openVM(page);
  // Gone if the page is ever left.
  await run(page, "touch /tmp/same-vm");
});

test.afterAll(async () => {
  await page?.close();
});

const toggle = () => page.getByRole("button", { name: "Rubies", exact: true });
const sidebar = () => page.locator("#ruby-sidebar");
const title = () => sidebar().locator("#ruby-sidebar-title");
const link = (version: string) => sidebar().getByRole("link", { name: rubyCommand(version), exact: true });
const terminalFocused = () =>
  page.evaluate(() => document.getElementById("terminal")!.contains(document.activeElement));

test("the gem opens the list beside the terminal", async () => {
  await expect(sidebar()).toBeHidden();
  // The rightmost thing in the bar, with the upload button there too.
  const upload = page.locator("#upload");
  await expect(upload).toBeVisible();
  expect((await toggle().boundingBox())!.x).toBeGreaterThan((await upload.boundingBox())!.x);
  await toggle().click();
  await expect(toggle()).toHaveAttribute("aria-expanded", "true");
  await expect(title()).toHaveText("Rubies");
  for (const { version } of loadVersions()) await expect(link(version)).toBeVisible();
  const terminal = (await page.locator("#terminal").boundingBox())!;
  expect(terminal.x).toBe(0);
  expect(terminal.x + terminal.width).toBeLessThanOrEqual((await sidebar().boundingBox())!.x);
});

test("a version's details open in place, and the VM carries on", async () => {
  for (const { version, released, sha256, patches } of loadVersions()) {
    await link(version).click();
    await expect(page).toHaveURL(/\/vm\/$/);
    await expect(title()).toHaveText(`Ruby ${version}`);
    const details = sidebar().getByRole("region", { name: "Details" });
    await expect(details).toContainText(released);
    await expect(details).toContainText(sha256);
    await expect(sidebar().getByRole("region", { name: "Patches" }).locator("article")).toHaveCount(patches.length);
    await sidebar().getByRole("button", { name: "All Rubies" }).click();
    await expect(link(version)).toBeFocused();
  }
  await page.locator("#terminal").click();
  expect(await run(page, "ls /tmp/same-vm")).toBe("/tmp/same-vm\n");
});

test("links between versions stay in the sidebar, and others open a new tab", async () => {
  const { version, patches } = loadVersions().find((r) => r.patches.some((p) => p.sameAs))!;
  const { sameAs } = patches.find((p) => p.sameAs)!;
  await link(version).click();
  await sidebar().getByRole("link", { name: `${sameAs}'s`, exact: true }).first().click();
  await expect(title()).toHaveText(`Ruby ${sameAs}`);
  await expect(page).toHaveURL(/\/vm\/$/);
  for (const anchor of await sidebar().locator("a:visible").all()) {
    const href = (await anchor.getAttribute("href"))!;
    if (!href.startsWith("/rubies/")) await expect(anchor).toHaveAttribute("target", "_blank");
  }
});

test("Escape closes it, back to the terminal, and it fits a phone", async () => {
  await title().focus();
  await page.keyboard.press("Escape");
  await expect(sidebar()).toBeHidden();
  expect(await terminalFocused()).toBe(true);
  await page.setViewportSize({ width: 375, height: 700 });
  await toggle().click();
  const box = (await sidebar().boundingBox())!;
  expect([box.x, box.width]).toEqual([0, 375]);
  await sidebar().getByRole("button", { name: "Close" }).click();
  await expect(sidebar()).toBeHidden();
  await expect(toggle()).toHaveAttribute("aria-expanded", "false");
  expect(await terminalFocused()).toBe(true);
});
