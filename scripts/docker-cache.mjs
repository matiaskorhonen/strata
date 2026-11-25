// Extra `docker build` arguments for an external BuildKit layer cache, used
// by CI so unchanged images don't rebuild from scratch. Off unless
// STRATA_DOCKER_CACHE is set to a cache backend that takes a scope, e.g.
// `type=gha` (needs a docker-container buildx builder as the default, and the
// Actions runtime variables in the environment). With it, each image reads and
// writes its own scope and is loaded into the local image store, since a
// docker-container builder keeps its results to itself otherwise.
export function dockerCacheArgs(scope) {
  const spec = process.env.STRATA_DOCKER_CACHE;
  if (!spec) return [];
  return [
    "--cache-from", `${spec},scope=${scope}`,
    "--cache-to", `${spec},scope=${scope},mode=max`,
    "--load",
  ];
}
