import { expect, type Page, test } from "@playwright/test";
import { loadVersions, rubyCommand, shellQuote } from "../../scripts/rubies.mjs";
import {
  acceptedLines,
  countAcceptedLines,
  firstLineOf,
  outputAfter,
  PROMPT,
  screenLines,
  waitForPromptLine,
} from "./terminal";

// The same four tests for every version in rubies/versions.json, with the
// code and expected output from its "checks". Load the page once and run every
// test against the same shell, starting from the saved state, where no Ruby
// has been read from the 9p store yet.
test.describe.configure({ mode: "serial" });
let page: Page;
/** Bytes of 9p file store fetched since the last reset, keyed by URL. */
const fetched = new Map<string, number>();

test.beforeAll(async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  page = await browser.newPage();
  page.on("pageerror", (err) => console.error("page error:", err));
  page.on("response", async (res) => {
    if (!res.url().includes("/flat/")) return;
    const body = await res.body().catch(() => null);
    if (body) fetched.set(res.url(), body.length);
  });
  await page.goto("/vm/");
  await waitForPromptLine(page, 60_000);
  await countAcceptedLines(page);
  await page.locator("#terminal").click();
});

test.afterAll(async () => {
  await page?.close();
});

async function run(command: string) {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

let statusChecks = 0;
/** Returns the last command's exit status, as printed by `echo`. */
async function exitStatus(): Promise<string | undefined> {
  // A unique tag, so an earlier check's output can't be mistaken for this one's.
  const tag = `status-${++statusChecks}`;
  await run(`echo ${tag}:$?`);
  let status: string | undefined;
  await expect
    .poll(async () => {
      const line = (await screenLines(page)).find((l) => l.startsWith(`${tag}:`));
      return (status = line?.slice(tag.length + 1));
    })
    .toMatch(/^\d+$/);
  await waitForPromptLine(page);
  return status;
}

/** Output lines, without the empty one after a trailing newline. */
const lines = (output: string) => output.replace(/\n$/, "").split("\n");

for (const { version, checks } of loadVersions()) {
  const ruby = rubyCommand(version);

  test(`${ruby} -e prints from a one-liner`, async () => {
    // Count only this version's files: earlier tests may have fetched shared libraries.
    fetched.clear();
    const command = `${ruby} -e ${shellQuote(checks.oneLiner.code)}`;
    const want = lines(checks.oneLiner.output);
    await run(command);
    await expect
      .poll(async () => (await outputAfter(page, `${PROMPT}${command}`)).slice(0, want.length))
      .toEqual(want);
    await waitForPromptLine(page);
    const bytes = [...fetched.values()].reduce((a, b) => a + b, 0);
    console.log(`first ${ruby} run fetched ${fetched.size} files, ${(bytes / 1024).toFixed(0)} KiB`);
    expect(await exitStatus()).toBe("0");
  });

  test(`${ruby} runs a script typed on stdin, ended with Ctrl-D`, async () => {
    const { script, output } = checks.stdin;
    const accepted = await acceptedLines(page);
    await run(ruby);
    // Bash's readline turns off the tty's echo while it edits a line, and
    // turns it back on when the line is accepted, so anything that arrives
    // before then reaches Ruby without being echoed, and a Ctrl-D in it is
    // a literal byte rather than EOF. In the guest that's a few milliseconds
    // after Enter, before bash forks, but Playwright types faster than that.
    await expect.poll(() => acceptedLines(page)).toBeGreaterThan(accepted);
    for (const line of script) {
      // Wait for the tty's echo of each line before typing the next.
      await run(line);
      await expect.poll(async () => (await screenLines(page)).some((l) => l === line)).toBe(true);
    }
    // Ctrl-D at the start of a line is EOF for the tty in canonical mode.
    await page.keyboard.press("Control+d");
    await expect.poll(async () => (await outputAfter(page, script.at(-1)!))[0]).toBe(output);
    await waitForPromptLine(page);
    expect(await exitStatus()).toBe("0");
  });

  test(`Ctrl-C interrupts a busy ${ruby} and returns to the prompt`, async () => {
    // print with parentheses, since 0.49 can't parse it without.
    await run(`${ruby} -e ${shellQuote(`${checks.busyLoop}; print("not-interrupted\\n")`)}`);
    // Let it get going, so the interrupt lands in the loop rather than at startup.
    await page.waitForTimeout(2000);
    expect((await screenLines(page)).filter((l) => l.trim()).at(-1)).not.toBe(PROMPT.trimEnd());
    await page.keyboard.press("Control+c");
    await waitForPromptLine(page);
    expect((await screenLines(page)).join("\n")).not.toContain("\nnot-interrupted");
    // Killed by SIGINT (128 + 2), unless the version says otherwise.
    expect(await exitStatus()).toBe(String(checks.interruptStatus ?? 130));
  });

  test(`${ruby} runs a bundled sample from ~/samples/${version}/`, async () => {
    const { script, args = [], output } = checks.samples[0];
    // In a subshell, so the next test starts in ~ again.
    const command = `(cd ~/samples/${version} && ${[ruby, script, ...args.map(shellQuote)].join(" ")})`;
    const want = lines(output);
    await run(command);
    await expect
      .poll(async () => (await outputAfter(page, `${PROMPT}${command}`)).slice(0, want.length))
      .toEqual(want);
    await waitForPromptLine(page);
    expect(await exitStatus()).toBe("0");
    // Nothing in it, the directory included, is writable.
    expect(await firstLineOf(page, `find ~/samples/${version}/ -perm /222 | wc -l`)).toBe("0");
  });
}
