// Extra `docker build` arguments for an external BuildKit layer cache, used
// by CI so unchanged images don't rebuild from scratch. Off unless
// STRATA_DOCKER_CACHE is set to a cache backend that takes a scope, e.g.
// `type=gha` (needs the Actions runtime variables in the environment, and a
// builder that can export caches: the default docker driver with the
// containerd image store, or a docker-container builder). With it, each image
// reads and writes its own scope. --load is a no-op with the docker driver and
// gets the image out of a docker-container builder, which otherwise keeps it.
export function dockerCacheArgs(scope) {
  const spec = process.env.STRATA_DOCKER_CACHE;
  if (!spec) return [];
  return [
    "--cache-from", `${spec},scope=${scope}`,
    "--cache-to", `${spec},scope=${scope},mode=max`,
    "--load",
  ];
}
