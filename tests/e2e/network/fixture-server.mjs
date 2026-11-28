#!/usr/bin/env node
// The upstream for the networking e2e tests: the Worker connects here for
// fixture.test and other.test (TEST_UPSTREAM_OVERRIDES in the .env files),
// checks Turnstile tokens at /siteverify (TEST_SITEVERIFY_URL), and answers
// DNS over HTTPS at /dns-query (TEST_DOH_URL).
import { createServer } from "node:http";
import { fakeDoh } from "../../support/doh.ts";
import { fakeSiteverify, readSiteverifyForm } from "../../support/siteverify.ts";

const port = Number(process.argv[2] ?? 8790);
createServer(async (req, res) => {
  if (req.url === "/health") return res.end("ok\n");
  if (req.url?.startsWith("/dns-query?")) {
    res.writeHead(200, { "content-type": "application/dns-json" });
    return res.end(JSON.stringify(fakeDoh(req.url)));
  }
  if (req.url === "/siteverify" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await readSiteverifyForm(req.headers["content-type"], Buffer.concat(chunks));
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(fakeSiteverify(form)));
  }
  res.writeHead(200, { "content-type": "text/plain", "set-cookie": "upstream=1" });
  // Not the Host header: the Worker connects here for both test hosts, so
  // that's always this server's own address. Tests tell requests apart by path.
  res.end(`strata fixture: ${req.method} ${req.url}\n`);
}).listen(port, "127.0.0.1", () => console.log(`fixture server on http://127.0.0.1:${port}/`));
