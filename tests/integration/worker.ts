// A test-only Worker that routes /session and /proxy to the same handlers as
// the Astro endpoints in src/pages/, so worker.test.ts can run them under
// `wrangler dev` without a build. The e2e network tests cover the real
// Astro Worker.
import { type Env, handleProxy, handleSession } from "../../src/server/handlers";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/session") return handleSession(request, env);
    if (pathname === "/proxy") return handleProxy(request, env);
    return new Response("Not found\n", { status: 404 });
  },
};
