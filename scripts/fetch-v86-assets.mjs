#!/usr/bin/env node
// Fetch the BIOS images and image tooling from the v86 repository at the
// commit pinned in v86.lock.json, verifying each file's SHA-256.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

const hex = (digits) => v.pipe(v.string(), v.regex(new RegExp(`^[0-9a-f]{${digits}}$`)));
const Lock = v.object({
  commit: hex(40),
  /** Path in the v86 repository to where it goes here, and its expected SHA-256. */
  files: v.record(v.string(), v.object({ dest: v.pipe(v.string(), v.nonEmpty()), sha256: hex(64) })),
});

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const parsed = v.safeParse(Lock, JSON.parse(await readFile(join(root, "v86.lock.json"), "utf8")));
if (!parsed.success) throw new Error(`Invalid v86.lock.json:\n${v.summarize(parsed.issues)}`);
const lock = parsed.output;
const raw = `https://raw.githubusercontent.com/copy/v86/${lock.commit}`;

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

for (const [src, { dest, sha256: expected }] of Object.entries(lock.files)) {
  const out = join(root, dest);
  try {
    if (sha256(await readFile(out)) === expected) {
      console.log(`ok       ${dest}`);
      continue;
    }
  } catch {
    // Missing; fetch it.
  }

  const res = await fetch(`${raw}/${src}`);
  if (!res.ok) throw new Error(`GET ${src}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = sha256(buf);
  if (actual !== expected) {
    throw new Error(`${src}: SHA-256 mismatch (expected ${expected}, got ${actual})`);
  }
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, buf);
  console.log(`fetched  ${dest}`);
}
