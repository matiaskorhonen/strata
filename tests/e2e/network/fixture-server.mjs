#!/usr/bin/env node
// The upstream for the networking e2e tests: the Worker connects here for
// fixture.test and other.test (TEST_UPSTREAM_OVERRIDES in the .env files).
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8790);
createServer((req, res) => {
  if (req.url === "/health") return res.end("ok\n");
  res.writeHead(200, { "content-type": "text/plain", "set-cookie": "upstream=1" });
  // Not the Host header: the Worker connects here for both test hosts, so
  // that's always this server's own address. Tests tell requests apart by path.
  res.end(`strata fixture: ${req.method} ${req.url}\n`);
}).listen(port, "127.0.0.1", () => console.log(`fixture server on http://127.0.0.1:${port}/`));
