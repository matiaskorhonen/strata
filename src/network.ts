// The page's half of guest networking: a Turnstile challenge, solved before
// boot, buys a session cookie from the Worker's /session, which /proxy then
// requires. See "Networking" in the README.

/** Renew this long before the session runs out. */
export const RENEW_BEFORE_MS = 5 * 60_000;

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface Turnstile {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId: string): void;
}

/**
 * The Turnstile site key from GET /session, or undefined when there's no
 * Worker (a plain static server) or networking isn't configured on it (a 503,
 * as from `astro dev` without .dev.vars). Then the guest's NIC has no backend and stays down.
 */
export async function networkSiteKey(root: string): Promise<string | undefined> {
  try {
    const res = await fetch(new URL("session", root), { cache: "no-store" });
    if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) return undefined;
    const { siteKey } = (await res.json()) as { siteKey?: unknown };
    return typeof siteKey === "string" && siteKey ? siteKey : undefined;
  } catch {
    return undefined;
  }
}

function loadTurnstile(): Promise<Turnstile> {
  // Check for the API itself: an element with id="turnstile" would also be window.turnstile.
  const existing = (window as { turnstile?: Partial<Turnstile> }).turnstile;
  if (typeof existing?.render === "function") return Promise.resolve(existing as Turnstile);
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () => resolve((window as unknown as { turnstile: Turnstile }).turnstile);
    script.onerror = () => reject(new Error("could not load Turnstile"));
    document.head.append(script);
  });
}

export type SessionState = "pending" | "ok" | "failed" | "expired";

export interface NetworkSession {
  /** The current state; see onChange. */
  readonly state: SessionState;
  /** Gets a new session now, e.g. after the proxy said the old one expired. */
  renew(): void;
}

export interface SessionOptions {
  root: string;
  siteKey: string;
  /** Where Turnstile draws its widget, which only appears if it needs the visitor to click. */
  container: HTMLElement;
  onChange(state: SessionState, detail?: string): void;
  /** Called with true when Turnstile needs the visitor to click its widget, and false once they have. */
  onInteractive?(visible: boolean): void;
}

/** Runs Turnstile and keeps a session cookie, renewing it before it expires. */
export function startSession({ root, siteKey, container, onChange, onInteractive }: SessionOptions): NetworkSession {
  let state: SessionState = "pending";
  let widget: string | undefined;
  let turnstile: Turnstile | undefined;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;

  const set = (next: SessionState, detail?: string) => {
    state = next;
    onChange(next, detail);
  };

  async function exchange(token: string) {
    try {
      const res = await fetch(new URL("session", root), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) throw new Error(`/session answered ${res.status}`);
      const { expiresAt } = (await res.json()) as { expiresAt: number };
      set("ok");
      clearTimeout(renewTimer);
      renewTimer = setTimeout(renew, Math.max(10_000, expiresAt - Date.now() - RENEW_BEFORE_MS));
    } catch (e) {
      set("failed", e instanceof Error ? e.message : String(e));
    }
  }

  function renew() {
    clearTimeout(renewTimer);
    if (turnstile && widget !== undefined) turnstile.reset(widget);
  }

  loadTurnstile()
    .then((t) => {
      turnstile = t;
      widget = t.render(container, {
        sitekey: siteKey,
        appearance: "interaction-only",
        "refresh-expired": "manual",
        callback: (token: string) => void exchange(token),
        "error-callback": (code: string) => {
          set("failed", `Turnstile error ${code}`);
          // Let Turnstile retry on its own.
          return false;
        },
        "expired-callback": () => renew(),
        "before-interactive-callback": () => onInteractive?.(true),
        "after-interactive-callback": () => onInteractive?.(false),
      });
    })
    .catch((e: Error) => set("failed", e.message));

  return {
    get state() {
      return state;
    },
    renew() {
      set("expired");
      renew();
    },
  };
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Wraps the fetch v86's fetch backend makes its requests with, to notice when
 * the proxy says the session has run out (a 401 with X-Strata-Session).
 */
export function watchForExpiry(fetchFn: FetchLike, onExpired: (reason: string) => void): FetchLike {
  return async (url, init) => {
    const res = await fetchFn(url, init);
    const reason = res.status === 401 ? res.headers.get("x-strata-session") : null;
    if (reason) onExpired(reason);
    return res;
  };
}
