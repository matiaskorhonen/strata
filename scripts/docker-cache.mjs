// The `docker` arguments that start an image build, with an external BuildKit
// layer cache when STRATA_DOCKER_CACHE is set, so CI doesn't rebuild unchanged
// images from scratch. Unset (the default), this is a plain `docker build`.
//
// STRATA_DOCKER_CACHE is a cache backend that takes a scope, e.g. `type=gha`
// (which needs the Actions runtime variables in the environment). With it, the
// build runs through `docker buildx build`, so it uses the builder named by
// BUILDX_BUILDER (or buildx's current one), each image reads and writes its
// own scope, and --load puts the result in the local image store, since a
// docker-container builder keeps it to itself otherwise.
export function dockerBuild(scope) {
  const spec = process.env.STRATA_DOCKER_CACHE;
  if (!spec) return ["build"];
  return [
    "buildx", "build",
    "--cache-from", `${spec},scope=${scope}`,
    "--cache-to", `${spec},scope=${scope},mode=max`,
    "--load",
  ];
}
