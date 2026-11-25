import { expect, type Page, test } from "@playwright/test";
import { outputAfter, PROMPT, screenLines, waitForPromptLine } from "./terminal";

// Load the page once and run every test against the same shell, starting from
// the saved state, where Ruby hasn't been read from the 9p store yet.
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
  await page.goto("/");
  await waitForPromptLine(page, 60_000);
  await page.locator("#terminal").click();
  fetched.clear();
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

test("ruby-0.95 -e prints from a one-liner", async () => {
  const command = `ruby-0.95 -e 'print "hello\\n"'`;
  await run(command);
  await expect.poll(async () => (await outputAfter(page, `${PROMPT}${command}`))[0]).toBe("hello");
  await waitForPromptLine(page);
  const bytes = [...fetched.values()].reduce((a, b) => a + b, 0);
  console.log(`first ruby-0.95 run fetched ${fetched.size} files, ${(bytes / 1024).toFixed(0)} KiB`);
  expect(await exitStatus()).toBe("0");
});

test("ruby-0.95 runs a script typed on stdin, ended with Ctrl-D", async () => {
  const script = [
    "def fact(n)",
    "  if n == 0 then 1 else n * fact(n - 1) end",
    "end",
    'print fact(10), "\\n"',
  ];
  await run("ruby-0.95");
  // Bash's readline turns off the tty's echo while it edits a line, and only
  // turns it back on when it runs the command, so anything typed before then
  // reaches Ruby without being echoed. Give the guest a moment to get there.
  await page.waitForTimeout(1000);
  for (const line of script) {
    // Wait for the tty's echo of each line before typing the next.
    await run(line);
    await expect.poll(async () => (await screenLines(page)).some((l) => l === line)).toBe(true);
  }
  // Ctrl-D at the start of a line is EOF for the tty in canonical mode.
  await page.keyboard.press("Control+d");
  await expect.poll(async () => (await outputAfter(page, script.at(-1)!))[0]).toBe("3628800");
  await waitForPromptLine(page);
  expect(await exitStatus()).toBe("0");
});

test("Ctrl-C interrupts a busy ruby-0.95 and returns to the prompt", async () => {
  await run(`ruby-0.95 -e 'while TRUE; end; print "not-interrupted\\n"'`);
  // Let it get going, so the interrupt lands in the loop rather than at startup.
  await page.waitForTimeout(2000);
  expect((await screenLines(page)).filter((l) => l.trim()).at(-1)).not.toBe(PROMPT.trimEnd());
  await page.keyboard.press("Control+c");
  await waitForPromptLine(page);
  expect((await screenLines(page)).join("\n")).not.toContain("\nnot-interrupted");
  // Killed by SIGINT: 128 + 2.
  expect(await exitStatus()).toBe("130");
});
