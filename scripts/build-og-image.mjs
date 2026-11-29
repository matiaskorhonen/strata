// Renders the pages' Open Graph image, public/og-image.png: boots the VM
// in Chromium, runs a few commands, prints the page to a PDF (so that the text
// is vectors) and crops that to the terminal.
//
// Usage: node scripts/build-og-image.mjs [URL]
//
// URL is a running site, by default `pnpm preview`'s. Needs Playwright's
// Chromium, and pdftocairo and ImageMagick (brew install poppler imagemagick).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const url = new URL("/vm/", process.argv[2] ?? "http://localhost:4321/");
const out = join(import.meta.dirname, "../public/og-image.png");
const commands = [`ruby-1.8.7-p374 -e 'puts "Hello from Ruby #{RUBY_VERSION}"'`, "ruby-0.49 -v"];
const background = "#101216"; // --background0 in src/styles/theme.css

/** Wide enough not to wrap the welcome, and tall enough not to scroll. */
const viewport = { width: 800, height: 450 };
const DPI = 384;
/** Device pixels per CSS pixel. */
const scale = DPI / 96;

const tmp = mkdtempSync(join(tmpdir(), "strata-og-"));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport });
  await page.goto(url.href);

  /** Waits for a prompt with nothing typed after it, the last of `count`. */
  const prompts = (count) =>
    page.waitForFunction(
      (count) => {
        const core = window.strata?.term.bridge;
        if (!core) return false;
        const lines = [];
        for (let y = 0; y < core.getRows(); y++) {
          let line = "";
          for (let x = 0; x < core.getCols(); x++) line += String.fromCodePoint(core.getCell(y, x).char || 32);
          if (line.trim()) lines.push(line.trimEnd());
        }
        return (
          lines.at(-1) === "root@strata:~#" && lines.filter((l) => l.startsWith("root@strata:~#")).length === count
        );
      },
      count,
      { timeout: 60_000 },
    );

  await prompts(1);
  // The guest's terminal size arrives just after a restore, and readline
  // redraws the prompt.
  await page.waitForTimeout(3000);
  await page.locator("#terminal").click();
  for (const [i, command] of commands.entries()) {
    await page.keyboard.type(command, { delay: 20 });
    await page.keyboard.press("Enter");
    await prompts(i + 2);
  }
  // Catch the cursor lit, not mid-blink.
  await page.addStyleTag({ content: "#terminal * { animation: none !important; }" });
  await page.waitForTimeout(500);

  const box = await page.locator("#terminal").boundingBox();
  await page.emulateMedia({ media: "screen" });
  const pdf = join(tmp, "vm.pdf");
  await page.pdf({
    path: pdf,
    width: `${viewport.width}px`,
    height: `${viewport.height}px`,
    printBackground: true,
    pageRanges: "1",
  });

  const px = (n) => String(Math.round(n * scale));
  const crop = ["-x", px(box.x), "-y", px(box.y), "-W", px(box.width), "-H", px(box.height)];
  execFileSync("pdftocairo", ["-png", "-singlefile", "-r", String(DPI), ...crop, pdf, join(tmp, "terminal")]);
  // Trims the empty part of the terminal, and centres the rest.
  execFileSync("magick", [
    join(tmp, "terminal.png"),
    ...["-bordercolor", background, "-border", "1", "-fuzz", "2%", "-trim", "+repage"],
    ...["-resize", "1104x534", "-background", background, "-gravity", "center", "-extent", "1200x630"],
    ...["-strip", "-colors", "128", `PNG8:${out}`],
  ]);
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
