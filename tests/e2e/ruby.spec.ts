import { expect, type Page, test } from "@playwright/test";
import { loadVersions, rubyCommand, shellQuote } from "../../scripts/rubies.ts";
import {
  browserOffset,
  commandOutput,
  expectGuestZone,
  firstLineOf,
  openVM,
  run,
  serialMark,
  typeLine,
  waitForOutput,
} from "./terminal";

// The same tests for every version in rubies/versions.toml, with the code and
// expected output from its "checks". Load the page once and run every test
// against the same shell, starting from the saved state, where no Ruby has
// been read from the 9p store yet. A failed test gets the next one a new page.
let page: Page;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  // A half-hour offset, for the localOffset checks.
  page = await browser.newPage({ timezoneId: "Asia/Kolkata" });
  page.on("pageerror", (err) => console.error("page error:", err));
  await openVM(page);
});

test.afterAll(async () => {
  await page?.close();
});

const exitStatus = () => firstLineOf(page, "echo $?");

for (const { version, checks } of loadVersions()) {
  const ruby = rubyCommand(version);

  test(`${ruby} runs a one-liner and a bundled sample, in the browser's zone`, async () => {
    expect(await run(page, `${ruby} -e ${shellQuote(checks.oneLiner.code)}`)).toBe(checks.oneLiner.output);
    expect(await exitStatus()).toBe("0");

    const { script, args = [], output } = checks.samples[0];
    // In a subshell, so the next command starts in ~ again.
    const sample = [ruby, script, ...args.map(shellQuote)].join(" ");
    expect(await run(page, `(cd ~/samples/${version} && ${sample})`)).toBe(output);
    expect(await exitStatus()).toBe("0");
    // Nothing in it, the directory included, is writable.
    expect(await firstLineOf(page, `find ~/samples/${version}/ -perm /222 | wc -l`)).toBe("0");

    await expectGuestZone(page);
    const offset = await firstLineOf(page, `${ruby} -e ${shellQuote(checks.localOffset)}`);
    expect(offset).toBe(await browserOffset(page));
  });

  test(`${ruby} runs a script typed on stdin, ended with Ctrl-D`, async () => {
    const { script, output } = checks.stdin;
    // Once bash has accepted the line, the tty echoes what's typed and takes
    // a Ctrl-D as EOF (see docs/terminal.md).
    const mark = await typeLine(page, ruby);
    for (const line of script) {
      const before = await serialMark(page);
      await page.keyboard.type(line);
      await page.keyboard.press("Enter");
      // Wait for the tty's echo of each line before typing the next.
      await waitForOutput(page, before, /\r\n/);
    }
    // Ctrl-D at the start of a line is EOF for the tty in canonical mode.
    await page.keyboard.press("Control+d");
    expect((await commandOutput(page, mark)).trimEnd().split("\n").at(-1)).toBe(output);
    expect(await exitStatus()).toBe("0");
  });

  test(`Ctrl-C interrupts a busy ${ruby} and returns to the prompt`, async () => {
    // print with parentheses, since 0.49 can't parse it without.
    const code = `print("busy\\n"); ${checks.busyLoop}; print("not-interrupted\\n")`;
    const mark = await typeLine(page, `${ruby} -e ${shellQuote(code)}`);
    // Once it's going, so the interrupt lands in the loop rather than at startup.
    await waitForOutput(page, mark, /2004l\r?busy\r\n/);
    await page.waitForTimeout(300);
    await page.keyboard.press("Control+c");
    expect(await commandOutput(page, mark)).not.toContain("\nnot-interrupted");
    // Killed by SIGINT (128 + 2), unless the version says otherwise.
    expect(await exitStatus()).toBe(String(checks.interruptStatus ?? 130));
  });
}
