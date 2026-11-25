#!/usr/bin/env node
// Build a historic Ruby for 32-bit x86 in Docker:
//
//   docker build --platform linux/386 -f rubies/Dockerfile
//       --build-context patches=patches/   (series in patches/ruby-<version>/)
//       --tag strata/ruby-<version>
//
// The tarball URL and SHA-256 come from rubies/versions.json. The image has
// Ruby in /opt/ruby/<version>/ and a ruby-<version> symlink on the PATH.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerCacheArgs } from "./docker-cache.mjs";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadVersion(version) {
  const versions = JSON.parse(readFileSync(join(root, "rubies", "versions.json"), "utf8"));
  const entry = versions[version];
  if (!entry) {
    throw new Error(
      `Unknown Ruby version ${JSON.stringify(version)}; known: ${Object.keys(versions).join(", ")}`,
    );
  }
  return entry;
}

export function imageTag(version) {
  return `strata/ruby-${version}`;
}

export function buildRuby(version) {
  const { url, sha256 } = loadVersion(version);
  const args = [
    "build",
    "--platform", "linux/386",
    "--file", join(root, "rubies", "Dockerfile"),
    "--build-context", `patches=${join(root, "patches")}`,
    "--build-arg", `RUBY_VERSION=${version}`,
    "--build-arg", `RUBY_TARBALL_URL=${url}`,
    "--build-arg", `RUBY_TARBALL_SHA256=${sha256}`,
    "--target", "ruby",
    "--tag", imageTag(version),
    ...dockerCacheArgs(`ruby-${version}`),
    join(root, "rubies"),
  ];
  console.log(`$ docker ${args.join(" ")}`);
  const res = spawnSync("docker", args, { stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`docker build exited with status ${res.status}`);
  return imageTag(version);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2];
  if (!version) {
    console.error("usage: build-ruby.mjs <version>   (a key in rubies/versions.json)");
    process.exit(2);
  }
  buildRuby(version);
}
