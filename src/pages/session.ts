// GET: the Turnstile site key. POST: a Turnstile token for a session cookie.
// Anything else is a 405 from handleSession. See "Networking" in the README.
import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleSession } from "../server/handlers";

export const prerender = false;

export const ALL: APIRoute = ({ request }) => handleSession(request, env);
