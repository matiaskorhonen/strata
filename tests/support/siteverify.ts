// A stand-in for Turnstile's siteverify that answers the way Cloudflare's
// test secret keys do (https://developers.cloudflare.com/turnstile/troubleshooting/testing/):
// a secret starting with 1x always passes, 2x always fails, and passing
// challenges are reported as solved on example.com. The Worker uses it when
// TEST_SITEVERIFY_URL points here, so most tests don't depend on Cloudflare.
// Plain erasable TypeScript, so Node can run it straight from
// tests/e2e/network/fixture-server.mjs.

export interface SiteverifyOutcome {
  success: boolean;
  hostname?: string;
  "error-codes": string[];
}

/** The reply to a siteverify POST with these form fields. */
export function fakeSiteverify(form: URLSearchParams | FormData): SiteverifyOutcome {
  const secret = String(form.get("secret") ?? "");
  const response = String(form.get("response") ?? "");
  if (!secret) return { success: false, "error-codes": ["missing-input-secret"] };
  if (!response) return { success: false, "error-codes": ["missing-input-response"] };
  if (secret.startsWith("1x")) return { success: true, hostname: "example.com", "error-codes": [] };
  if (secret.startsWith("2x")) return { success: false, "error-codes": ["invalid-input-response"] };
  return { success: false, "error-codes": ["invalid-input-secret"] };
}

/** Reads a siteverify request body: multipart (what the Worker sends) or URL-encoded. */
export async function readSiteverifyForm(contentType: string | undefined, body: Buffer): Promise<FormData | URLSearchParams> {
  if (contentType?.startsWith("multipart/form-data")) {
    return new Response(new Uint8Array(body), { headers: { "content-type": contentType } }).formData();
  }
  return new URLSearchParams(body.toString("utf8"));
}
