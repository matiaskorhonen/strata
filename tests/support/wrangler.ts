/**
 * Environment for `wrangler dev` on the real build. Wrangler always watches the
 * assets, with chokidar, which on macOS keeps a file descriptor open per file.
 * macOS can't spawn a process with a descriptor of 10240 (OPEN_MAX) or more,
 * whatever the ulimit, so with the guest image's 11,000 files wrangler fails
 * with "spawn EBADF". Polling keeps none open, and at this interval takes next
 * to no CPU; the assets don't change during the tests.
 * https://github.com/cloudflare/workers-sdk/issues/16264
 */
export const noAssetWatchers: Record<string, string> =
  process.platform === "darwin" ? { CHOKIDAR_USEPOLLING: "1", CHOKIDAR_INTERVAL: "60000" } : {};
