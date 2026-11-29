// Renders the pages' Open Graph image, public/og-image.png, and an SVG of it,
// public/og-image.svg: boots the VM in Chromium, runs a few commands, prints the
// page to a PDF (so that the text is vectors) and crops that to the terminal.
//
// Usage: node scripts/build-og-image.mjs [URL]
//
// URL is a running site, by default `pnpm preview`'s. Needs Playwright's
// Chromium, and pdftocairo and ImageMagick (brew install poppler imagemagick).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const url = new URL("/vm/", process.argv[2] ?? "http://localhost:4321/");
const out = join(import.meta.dirname, "../public/og-image.png");
const outSvg = join(import.meta.dirname, "../public/og-image.svg");
const commands = [`ruby-1.8.7 -e 'puts "Hello from Ruby #{RUBY_VERSION}"'`, "ruby-0.49 -v"];
const background = "#101216"; // --background0 in src/styles/theme.css

/** Wide enough not to wrap the welcome, and tall enough not to scroll. */
const viewport = { width: 800, height: 450 };
const DPI = 384;
/** Device pixels per CSS pixel. */
const scale = DPI / 96;
/** The image's size, and the most of it the terminal's text takes up. */
const size = { width: 1200, height: 630 };
const inner = { width: 1104, height: 534 };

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
  const trim = [
    join(tmp, "terminal.png"),
    ...["-bordercolor", background, "-border", "1", "-fuzz", "2%", "-trim"],
  ];
  execFileSync("magick", [
    ...[...trim, "+repage", "-resize", `${inner.width}x${inner.height}`, "-background", background],
    ...["-gravity", "center", "-extent", `${size.width}x${size.height}`],
    ...["-strip", "-colors", "128", `PNG8:${out}`],
  ]);

  // The same crop of the PDF as an SVG, with the text as outlines.
  const trimmed = execFileSync("magick", [...trim, "-format", "%w %h %X %Y", "info:"], { encoding: "utf8" });
  const [width, height, left, top] = trimmed.split(" ").map(Number);
  // In the PDF's points. The 1s are -border's.
  const pt = (n) => (n * 72) / DPI;
  const area = {
    x: pt(left - 1 + Math.round(box.x * scale)),
    y: pt(top - 1 + Math.round(box.y * scale)),
    width: pt(width),
    height: pt(height),
  };
  const svg = join(tmp, "vm.svg");
  execFileSync("pdftocairo", ["-svg", pdf, svg]);
  writeFileSync(outSvg, await cropSvg(readFileSync(svg, "utf8"), area));
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}

/**
 * Reduces pdftocairo's SVG of the whole page to what's in `area`, centred on the
 * background. pdftocairo gives every character, spaces included, a group of its
 * own, and draws dim text through a mask: this groups them by colour instead.
 */
async function cropSvg(source, area) {
  const page = await browser.newPage();
  const { glyphs, groups } = await page.evaluate(
    ({ source, area }) => {
      const doc = new DOMParser().parseFromString(source, "image/svg+xml");
      const XLINK = "http://www.w3.org/1999/xlink";
      const num = (n) => String(Number(Number(n).toFixed(3)));
      const round = (d) => d.trim().replace(/-?\d+\.\d+/g, num);
      const hex = (fill) =>
        `#${fill
          .match(/[\d.]+(?=%)/g)
          .map((n) => Math.round(n * 2.55).toString(16).padStart(2, "0"))
          .join("")}`;
      const inArea = (x, y) =>
        x >= area.x - 1 && x <= area.x + area.width + 1 && y >= area.y - 1 && y <= area.y + area.height + 1;

      const glyphs = new Map(); // pdftocairo's id => { id, d }
      const groups = new Map(); // attributes => elements
      const add = (fill, opacity, element) => {
        const key = `fill="${hex(fill)}"${opacity < 1 ? ` fill-opacity="${opacity}"` : ""}`;
        groups.set(key, [...(groups.get(key) ?? []), element]);
      };

      const walk = (node, { fill, opacity, dx, dy }) => {
        for (const el of node.children) {
          if (el.localName === "defs") continue;
          const next = { fill: el.getAttribute("fill") ?? fill, opacity, dx, dy };
          const mask = el.getAttribute("mask")?.match(/#([^)]+)/)[1];
          if (mask) next.opacity *= Number(doc.getElementById(mask).querySelector("rect").getAttribute("fill-opacity"));
          if (el.localName === "g") walk(el, next);
          else if (el.localName === "path") {
            const d = round(el.getAttribute("d"));
            const points = [...d.matchAll(/(-?[\d.]+) (-?[\d.]+)(?= [A-Z]|$)/g)];
            if (el.hasAttribute("fill") && points.every(([, x, y]) => inArea(Number(x) + dx, Number(y) + dy)))
              add(next.fill, next.opacity, `<path d="${d}"/>`);
          } else if (el.localName === "use") {
            const target = doc.getElementById(el.getAttributeNS(XLINK, "href").slice(1));
            const offset = el.getAttribute("transform")?.match(/matrix\(1, 0, 0, 1, (.+), (.+)\)/);
            if (offset) {
              walk(target, { ...next, dx: dx + Number(offset[1]), dy: dy + Number(offset[2]) });
              continue;
            }
            const d = round(target.querySelector("path")?.getAttribute("d") ?? "");
            const x = Number(el.getAttribute("x")) + dx;
            const y = Number(el.getAttribute("y")) + dy;
            if (!d || !inArea(x, y)) continue;
            if (!glyphs.has(target.id)) glyphs.set(target.id, { id: `g${glyphs.size}`, d });
            add(next.fill, next.opacity, `<use href="#${glyphs.get(target.id).id}" x="${num(x)}" y="${num(y)}"/>`);
          }
        }
      };
      walk(doc.documentElement, { fill: null, opacity: 1, dx: 0, dy: 0 });
      return { glyphs: [...glyphs.values()], groups: [...groups] };
    },
    { source, area },
  );

  const zoom = Math.min(inner.width / area.width, inner.height / area.height);
  const x = (size.width - area.width * zoom) / 2 - area.x * zoom;
  const y = (size.height - area.height * zoom) / 2 - area.y * zoom;
  const label = "A terminal listing the Rubies in the VM and running two of them.";
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}" role="img" aria-label="${label}">`,
    "  <defs>",
    ...glyphs.map(({ id, d }) => `    <path id="${id}" d="${d}"/>`),
    "  </defs>",
    `  <rect width="${size.width}" height="${size.height}" fill="${background}"/>`,
    `  <g transform="translate(${x.toFixed(3)} ${y.toFixed(3)}) scale(${zoom.toFixed(5)})">`,
    ...groups.flatMap(([attributes, elements]) => [
      `    <g ${attributes}>`,
      ...elements.map((element) => `      ${element}`),
      "    </g>",
    ]),
    "  </g>",
    "</svg>",
    "",
  ].join("\n");
}
