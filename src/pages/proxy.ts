// The guest's HTTP proxy, /proxy?url=<target>. ALL because the proxy takes
// GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS, and handleProxy refuses
// any other method itself. See "Networking" in the README.
import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleProxy } from "../server/handlers";

export const prerender = false;

export const ALL: APIRoute = ({ request }) => handleProxy(request, env);
