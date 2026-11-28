# Networking

The guest can make plain HTTP requests to the outside world, so Ruby 1.0's `TCPsocket` (or bash's `/dev/tcp`) can fetch something real:

```bash
exec 3<>/dev/tcp/example.com/80; printf 'GET / HTTP/1.0\r\nHost: example.com\r\n\r\n' >&3; cat <&3
```

## Backend

The guest has a virtio NIC (`net_device` in `v86MachineOptions`) behind v86's `fetch` backend, which emulates a tiny network in the page: DHCP hands out `192.168.86.100` with `192.168.86.1` as the gateway and DNS server, DNS answers every name with `192.168.87.1`, and a TCP connection to port 80 on any address is read as an HTTP request and replayed with `fetch()` to the URL its request line and `Host` header name. Nothing but HTTP gets out: no HTTPS from the guest, no other ports, no UDP. On an `https:` page, v86 turns the guest's `http://` URLs into `https://` ones, so the guest talks plain HTTP while the request leaves over TLS (and an upstream redirect from `http` to `https` just works). Why not v86's other backends is in a comment on `net_device` in `src/guest.ts`.

## Proxy

A browser can't `fetch()` arbitrary sites (CORS), so v86 sends every request to `/proxy?url=<target>` (its `cors_proxy` option), an Astro endpoint in the site's Worker, on the same origin as the page (`src/pages/proxy.ts` and `session.ts`, thin wrappers around the handlers in `src/server/`; the assets are served without running the Worker). Same origin means no CORS headers or preflights, and the session can be a cookie. The proxy:

- only answers the page's own `fetch()`es: `Sec-Fetch-Site: same-origin` and `Sec-Fetch-Dest: empty`, so not other sites, and not a navigation or an embed on ours;
- needs a valid session (below), and answers `401` with `X-Strata-Session: missing`, `invalid` or `expired` otherwise;
- rate limits on the session ID with the Workers rate limiting binding: 120 units a minute, a `GET` or `HEAD` costing 1 and anything else 5. These limits are counted per Cloudflare location, so they're approximate;
- forwards at most 1 MiB of request body (`MAX_BODY_BYTES` in `src/server/proxy.ts`, with the other limits);
- answers `504` if the upstream hasn't sent its response headers within 30 s (`HEADERS_TIMEOUT_MS`), counting every redirect and DNS lookup, and cuts the response body off if it isn't all there 120 s after the headers (`BODY_TIMEOUT_MS`), so a stalled or trickling upstream can't hold a request open (Workers set no time limit of their own on a subrequest, nor on a request whose client is still connected). It also cancels the upstream request when the guest's request goes away (`request.signal`; this doesn't fire under `wrangler dev`, so only the unit tests cover it);
- only fetches `http:` and `https:` URLs without credentials, whose host passes the checks below, and follows redirects itself, up to five, checking every hop (303 turns a `POST` into a `GET`, as does 301 or 302; 307 and 308 keep the method and body);
- drops `Cookie`, `Referer`, `Origin`, `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `CF-*` and `Sec-*` from the request, and `Set-Cookie`, HSTS, CSP, `Alt-Svc`, `Clear-Site-Data`, CORS, `Link`, `Refresh` and reporting headers from the response. Responses get `Content-Security-Policy: sandbox; default-src 'none'`, `nosniff` and `no-store`, so an upstream page can never act as one of ours. So the session cookie never reaches an upstream, and an upstream's cookies never reach our origin.

## Allowlist

Off by default. If `ALLOWED_HOSTS` (a var in `wrangler.jsonc`) is empty or unset, any public host is allowed; set it to hostnames separated by commas to allow only those (exact matches, ignoring case and a trailing dot). Some targets are refused either way, including when a redirect points at them: the proxy's own hostname (so it can't call itself), IP literals (every IPv4 spelling the URL parser accepts, and IPv6), `localhost` and `*.localhost`, `*.local`, `*.internal`, and single-label names.

## DNS checks

Names are checked by what they resolve to as well, since a public name can point anywhere (`127.0.0.1.nip.io`), and Cloudflare doesn't document what a Worker's `fetch()` does with a name that resolves to a private address. Before every hop, even to an allowlisted host, the proxy looks up the A and AAAA records with Cloudflare's DNS over HTTPS (`src/server/dns.ts`) and answers `403` ("resolves to a non-public address") if any address is:

- loopback (`127/8`, `::1`) or `0/8`;
- private (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`) or CGNAT (`100.64/10`);
- link-local (`169.254/16`, which includes the metadata address, and `fe80::/10`);
- IPv4-mapped IPv6 (`::ffff:0:0/96`), multicast, or in any other range IANA lists as not globally reachable. NAT64 and 6to4 addresses are judged by the IPv4 address in them.

A name with no addresses, or a lookup that fails, gets a `502`. The proxy follows the CNAME chain itself rather than trusting the resolver's, and fails the lookup on a loop, more than 8 CNAMEs (`MAX_CNAME_CHAIN`), a name with two CNAMEs, more than 64 records, or an answer that is over 64 KiB or truncated. The lookups count towards the 30 s headers deadline. This can't rule out DNS rebinding entirely, since `fetch()` resolves the name again, but both lookups go to Cloudflare's resolver. The Worker also has the `global_fetch_strictly_public` compatibility flag, so a `fetch()` to another hostname on its own zone goes out as if from the public Internet rather than straight to its origin (the flag does nothing under local workerd, so no test covers it).

## Watching for abuse

With the allowlist off, Turnstile and the rate limit are the only protection against abuse, so watch the Worker's logs (observability is on; each request logs the first 8 characters of its session ID, the method, the target and the status) after launch, and turn the allowlist on if anything odd shows up.

## Sessions

Before booting, the page asks `GET /session` for the Turnstile site key. If that fails (a plain static server, or a Worker or `astro dev` without the keys and secrets), networking is off: the guest still has its NIC, which is part of the saved state, but no backend behind it, and the page doesn't bring it up. Otherwise the page renders a Turnstile widget in managed mode, which stays invisible unless Turnstile wants a click (then it shows in the bottom-right corner), and doesn't hold up the boot. It POSTs the token to `/session`, and the Worker checks it with `siteverify`, requiring `success` and that `hostname` is the request's own (or `TURNSTILE_HOSTNAME`, for tests: Turnstile's test keys always say `example.com`). It then sets a stateless session cookie, `strata_session`: a random ID and an expiry an hour away, signed with HMAC-SHA256 under `SESSION_SECRET` (`HttpOnly; Secure; SameSite=Strict; Path=/proxy; Max-Age=3600`). Nothing is stored on the server.

## Expiry

v86 builds the proxy URL afresh for every request, and the session is a cookie, so a session can be renewed without touching the emulator. Five minutes before it runs out, the page resets the widget, which solves a new challenge and gets a new cookie. If a request still comes back `401` with `X-Strata-Session` (a laptop that slept through the renewal, say), the guest sees the `401`, and the page notes it in the corner and renews.

## In the guest

The image has `systemd-networkd` (part of bookworm's `systemd`) configured to DHCP on any Ethernet interface (`images/debian/network/`), but disabled, so DHCP never runs at build time or while the state is saved: a restored guest would otherwise keep a lease from the build. Once the page has set the clock (see [The guest's clock](clock.md)), it writes `net up` to the [control port](control-service.md), and `strata-control` starts `systemd-networkd` (or restarts it if it's already running: `networkctl reconfigure` needs D-Bus, which the guest doesn't have), waits for an address with `systemd-networkd-wait-online` (30 s at most), points `/etc/resolv.conf` at the DNS server from the lease, and answers `net ok <address>` or `net failed`. As with the time, anything unrecognised on the port is ignored, and the lines after it are still applied. The page doesn't hold the prompt for this; a request made in the first second or two after the prompt appears may find the network still coming up. `pnpm build:state` checks that the guest has a NIC besides `lo` and that `systemd-networkd` is inactive when the state is saved. v86 normally gives a restored NIC a new random MAC, which the guest wouldn't notice, so the page and the state builder pass `preserve_mac_from_state_image`: fetch-backend guests can't see each other, so they can all share the build's MAC. Ruby 0.95 has no socket extension, so it can't use the network.

## Setting it up

The Turnstile widget is `strata` on the Cloudflare account (managed mode, hostname `strata.matias.workers.dev`; add a custom domain there too if one is added), and its site key is `TURNSTILE_SITE_KEY` in `wrangler.jsonc`. The Worker also needs two secrets, the widget's secret key (from the widget's settings in the dashboard) and a random session key:

```bash
pnpm exec wrangler secret put TURNSTILE_SECRET_KEY
```

```bash
openssl rand -base64 32 | pnpm exec wrangler secret put SESSION_SECRET
```

Until all three are set, `/session` and `/proxy` answer `503` and the page runs with networking off. Changing `SESSION_SECRET` ends every session.

## In development

`astro dev` (and `astro preview`) read vars and secrets from `.dev.vars`, which is ignored by git. To work on networking locally, use the e2e tests' settings, Turnstile's always-pass test keys, and start the fixture server that `fixture.test` and `other.test` go to:

```bash
cp tests/e2e/network/open.env .dev.vars
```

```bash
node tests/e2e/network/fixture-server.mjs 8790
```

Then, after restarting `pnpm dev`, `exec 3<>/dev/tcp/fixture.test/80` and an HTTP request in the guest reach the fixture through `/proxy`. The fixture server also does the proxy's DNS (`TEST_DOH_URL`, `tests/support/doh.ts`), which knows only the test hosts, so real sites don't resolve with these settings; drop `TEST_DOH_URL` from `.dev.vars` to use Cloudflare's DNS and reach them instead. Delete `.dev.vars` to turn networking off again.
