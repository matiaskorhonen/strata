#!/usr/bin/env node
// Build a guest image for v86 and convert it to a lazily loaded 9p store:
//
//   build-ruby.mjs <v>, docker cp      build/rubies/  (every rubies/versions.json entry)
//   docker build --platform linux/386  images/<name>/  (--build-context rubies=build/rubies)
//   docker export                      build/images/<name>/export.tar
//   filter-rootfs.py                   build/images/<name>/rootfs.tar
//   fs2json.py --zstd                  public/images/<name>/fs.json
//   copy-to-sha256.py --zstd           public/images/<name>/flat/
//   build-state.mjs                    public/images/<name>/state.{bin.zst,json}
//
// The export and conversion are skipped when the image ID and the conversion
// tools match the last conversion (build/images/<name>/conversion.json).
//
// The v86 Python tools run in a pinned Python container so the host only
// needs Docker and Node. Run `pnpm fetch:v86` first to fetch them.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRuby } from "./build-ruby.mjs";
import { dockerBuild } from "./docker-cache.mjs";

// Python >= 3.14 ships zstd in the standard library, which the tools use.
const PYTHON_IMAGE =
  "python:3.14-slim@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const name = process.argv[2];
if (!name || !/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
  console.error("usage: build-image.mjs <name>   (a directory under images/)");
  process.exit(2);
}

const context = join(root, "images", name);
const tools = join(root, "build", "v86", "tools");
const work = join(root, "build", "images", name);
const out = join(root, "public", "images", name);
const tag = `strata/${name}`;
const container = `strata-${name}-export`;

if (!existsSync(join(context, "Dockerfile"))) {
  throw new Error(`No Dockerfile in ${relative(root, context)}`);
}
for (const tool of ["fs2json.py", "copy-to-sha256.py"]) {
  if (!existsSync(join(tools, tool))) {
    throw new Error(`Missing ${relative(root, join(tools, tool))}; run \`pnpm fetch:v86\``);
  }
}

function run(cmd, args, { allowFail = false } = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, { stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowFail) {
    throw new Error(`${cmd} exited with status ${res.status}`);
  }
}

await mkdir(work, { recursive: true });
const exported = join(work, "export.tar");

// Stage every historic Ruby's install directory and ruby-<version> symlink
// from its build image, laid out as they should land in the guest, so the
// guest's Dockerfile can COPY them without pulling in compilers.
const rubies = join(root, "build", "rubies");
await rm(rubies, { recursive: true, force: true });
await mkdir(join(rubies, "opt", "ruby"), { recursive: true });
await mkdir(join(rubies, "usr", "local", "bin"), { recursive: true });
const versions = Object.keys(JSON.parse(await readFile(join(root, "rubies", "versions.json"), "utf8")));
for (const version of versions) {
  const rubyTag = buildRuby(version);
  const rubyContainer = `strata-ruby-${version}-export`;
  run("docker", ["rm", "--force", rubyContainer], { allowFail: true });
  run("docker", ["create", "--platform", "linux/386", "--name", rubyContainer, rubyTag]);
  try {
    run("docker", ["cp", `${rubyContainer}:/opt/ruby/${version}`, join(rubies, "opt", "ruby", version)]);
    // docker cp copies the symlink itself, not its target.
    run("docker", ["cp", `${rubyContainer}:/usr/local/bin/ruby-${version}`, join(rubies, "usr", "local", "bin")]);
  } finally {
    run("docker", ["rm", "--force", rubyContainer], { allowFail: true });
  }
}

run("docker", [
  ...dockerBuild(`image-${name}`),
  "--platform", "linux/386",
  "--build-context", `rubies=${rubies}`,
  "--tag", tag, context,
]);

// The export and 9p conversion only depend on the image and the conversion
// tools, and copy-to-sha256.py takes minutes, so skip them when neither has
// changed since the last conversion. The key is recorded in conversion.json
// only once a conversion has finished, so an interrupted one is redone.
const inspect = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag], { encoding: "utf8" });
if (inspect.status !== 0) throw new Error(`docker image inspect ${tag} failed: ${inspect.stderr}`);
const imageId = inspect.stdout.trim();
const conversionKey = createHash("sha256");
conversionKey.update(`${imageId}\n${PYTHON_IMAGE}\n`);
for (const file of [
  join(root, "scripts", "filter-rootfs.py"),
  join(tools, "fs2json.py"),
  join(tools, "copy-to-sha256.py"),
]) {
  conversionKey.update(await readFile(file));
}
const key = conversionKey.digest("hex");
const stamp = join(work, "conversion.json");
const previous = await readFile(stamp, "utf8").then(JSON.parse, () => null);

if (previous?.key === key && existsSync(join(out, "fs.json")) && existsSync(join(out, "flat"))) {
  console.log(`\n${relative(root, out)}/ is up to date for ${imageId} (conversion ${key.slice(0, 12)}); skipping the export and 9p conversion`);
} else {
  await rm(stamp, { force: true });

  run("docker", ["rm", "--force", container], { allowFail: true });
  run("docker", ["create", "--platform", "linux/386", "--name", container, tag]);
  try {
    run("docker", ["export", "--output", exported, container]);
  } finally {
    run("docker", ["rm", "--force", container], { allowFail: true });
  }

  // Replace the previous output wholesale so stale files don't linger.
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, "flat"), { recursive: true });

  const user =
    typeof process.getuid === "function" ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  const python = (script, ...args) =>
    run("docker", [
      "run", "--rm", ...user,
      "--volume", `${tools}:/tools:ro`,
      "--volume", `${join(root, "scripts")}:/scripts:ro`,
      "--volume", `${work}:/work`,
      "--volume", `${out}:/out`,
      PYTHON_IMAGE, "python3", "-I", script, ...args,
    ]);

  python("/scripts/filter-rootfs.py", "/work/export.tar", "/work/rootfs.tar");
  python("/tools/fs2json.py", "--zstd", "--out", "/out/fs.json", "/work/rootfs.tar");
  python("/tools/copy-to-sha256.py", "--zstd", "/work/rootfs.tar", "/out/flat");

  await writeFile(stamp, JSON.stringify({ key, imageId }, null, 2) + "\n");
  const { size } = await stat(join(out, "fs.json"));
  console.log(`\nWrote ${relative(root, out)}/ (fs.json: ${(size / 1024).toFixed(0)} KiB, conversion ${key.slice(0, 12)})`);
}

// The saved state is only valid for this exact image, so always rebuild it
// here, even when the conversion was skipped. build-state.mjs removes the old
// one first, so if this fails the page cold boots instead of restoring a
// stale state.
run(process.execPath, [join(root, "scripts", "build-state.mjs"), name]);
