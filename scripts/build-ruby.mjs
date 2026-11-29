#!/usr/bin/env node
// Build a historic Ruby for 32-bit x86 in Docker:
//
//   docker build --platform linux/386 -f rubies/Dockerfile
//       --tag strata/ruby-<version> rubies/   (series in rubies/patches/<version>/)
//
// The tarball URL and SHA-256 come from rubies/versions.toml. The image has
// Ruby in /opt/ruby/<version>/ and a ruby-<version> symlink on the PATH, with
// the commands for its REPL, if it has one (rubies/repl.sh).
//
// With no argument, builds every version in rubies/versions.toml.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerBuild } from "./docker-cache.mjs";
import { loadVersions, root, rubyCommand, selectVersions } from "./rubies.ts";

export function imageTag(version) {
  return `strata/ruby-${version}`;
}

/** Builds one entry from loadVersions() and returns its image tag. */
export function buildRuby({ version, url, sha256, repl }) {
  const args = [
    ...dockerBuild(rubyCommand(version)),
    "--platform", "linux/386",
    "--file", join(root, "rubies", "Dockerfile"),
    "--build-arg", `RUBY_VERSION=${version}`,
    "--build-arg", `RUBY_TARBALL_URL=${url}`,
    "--build-arg", `RUBY_TARBALL_SHA256=${sha256}`,
    ...(repl ? ["--build-arg", `REPL_COMMAND=${repl.command}`, "--build-arg", `REPL_SCRIPT=${repl.script}`] : []),
    "--target", "ruby",
    "--tag", imageTag(version),
    join(root, "rubies"),
  ];
  console.log(`$ docker ${args.join(" ")}`);
  const res = spawnSync("docker", args, { stdio: "inherit" });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`docker build exited with status ${res.status}`);
  return imageTag(version);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 3) {
    console.error("usage: build-ruby.mjs [version]   (a version in rubies/versions.toml; default: all)");
    process.exit(2);
  }
  for (const entry of selectVersions(loadVersions(), process.argv[2])) buildRuby(entry);
}
