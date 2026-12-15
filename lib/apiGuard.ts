import { timingSafeEqual } from "crypto";
import type { NextApiRequest, NextApiResponse } from "next";

// The gate in front of the storefront's own API routes: the ones that spend
// money on Bedrock (the AI features) and the ones that change the demo (the
// generators and Reset demo). Without it anyone on the internet could run up
// the Bedrock bill, start traffic generators or reset someone's demo mid-call.
//
// Three checks, in this order:
//
// 1. A rate limit per client address and per route, so one caller cannot
//    flood a route and the whole store has a ceiling whatever the caller.
//    Counted in this process, which is fine because each store runs one pod
//    (lib/generator/runner.ts relies on the same thing).
// 2. A shared key, DEMO_API_SECRET, that the browser sends as x-demo-key on
//    every guarded call. Each store has its own, made by the build and kept
//    in the pod's Kubernetes Secret, and the page fetches it from
//    /api/demo-key. It is the store's identity rather than a visitor's: a
//    visitor can read it from the page, and that is accepted. What it stops
//    is scanners and scripts that hit every *-togglewear host alike, other
//    sites making a visitor's browser call these routes (a custom header
//    needs a CORS preflight, which fails), and a key that leaks being good
//    for one store only, until that store's next rotation.
// 3. Body size, set per route as a bodyParser sizeLimit in its exported
//    config, and field lengths, checked by each route.
//
// Fails closed: a production store with no DEMO_API_SECRET answers 503 on
// every guarded route rather than serving them open. In development a
// missing key is allowed, with a warning, so npm run dev works out of the box.

export const DEMO_KEY_HEADER = "x-demo-key";

export const PUBLIC_MODE = process.env.PUBLIC_MODE === "true";

export type Limit = { perClient: number; total: number };

// Requests allowed per minute, per client address and in total per route.
//
// The totals are the store's Bedrock spending cap, so they are set for what
// a store actually is: one person presenting, perhaps a couple following
// along. Each AI answer takes a few seconds, so 30 a minute from one address
// is more than anyone can click, and 40 across the store leaves room for a
// second browser without letting a patient script run the bill up all day.
// There is no spend alert behind these; they are the control.
export const LIMITS = {
  ai: { perClient: 30, total: 40 },
  feedback: { perClient: 30, total: 60 },
  // Start/stop and status: the Cmd+K panel polls status once a second, but
  // that is a GET, which is not counted. Only POSTs are.
  control: { perClient: 20, total: 60 },
  // Each reset is a handful of LaunchDarkly API calls.
  reset: { perClient: 5, total: 10 },
  key: { perClient: 60, total: 600 },
} satisfies Record<string, Limit>;

const PUBLIC_AI_PER_MINUTE: Limit = { perClient: 6, total: 20 };
const PUBLIC_AI_PER_DAY: Limit = { perClient: 15, total: 100 };

const CLOSED_WHEN_PUBLIC = new Set(["demo-reset", "generators"]);

const WINDOW_MS = 60_000;
// Above this many live windows, expired ones are swept on the next request.
const SWEEP_ABOVE = 10_000;

type Window = { count: number; resetAt: number };

// On globalThis so the dev server's module reloads keep the counts.
const scope = globalThis as typeof globalThis & {
  __togglewearRateWindows?: Map<string, Window>;
  __togglewearDaily?: { day: string; counts: Map<string, number> };
};
const windows = (scope.__togglewearRateWindows ??= new Map());

// Counts one request against key and answers with how many seconds until the
// window resets, or 0 when the request is within the limit.
function count(key: string, limit: number, now: number): number {
  if (windows.size > SWEEP_ABOVE) {
    for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
  }
  let window = windows.get(key);
  if (!window || window.resetAt <= now) {
    window = { count: 0, resetAt: now + WINDOW_MS };
    windows.set(key, window);
  }
  window.count += 1;
  return window.count > limit ? Math.max(1, Math.ceil((window.resetAt - now) / 1000)) : 0;
}

const daily = (scope.__togglewearDaily ??= { day: "", counts: new Map() });

function countDaily(client: string, now: number): "store" | "client" | null {
  const day = new Date(now).toISOString().slice(0, 10);
  if (daily.day !== day) {
    daily.day = day;
    daily.counts.clear();
  }
  const store = daily.counts.get("*") ?? 0;
  const mine = daily.counts.get(client) ?? 0;
  if (store >= PUBLIC_AI_PER_DAY.total) return "store";
  if (mine >= PUBLIC_AI_PER_DAY.perClient) return "client";
  daily.counts.set("*", store + 1);
  daily.counts.set(client, mine + 1);
  return null;
}

const DAILY_MESSAGES = {
  store: "ToggleWear's AI features have answered all they can for today. Come back tomorrow!",
  client: "You've reached today's limit for AI answers. Come back tomorrow!",
};

// The address the request came from. The ingress sets X-Real-IP to the
// client's address; X-Forwarded-For is the fallback for other proxies, and
// the socket for a store run by hand.
export function clientAddress(req: NextApiRequest): string {
  const real = req.headers["x-real-ip"];
  if (typeof real === "string" && real) return real.trim();
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

function demoKeyMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

let warnedOpen = false;

// Whether this request may go on. When it may not, the request has been
// answered (429 over the limit, 503 with no key configured, 401 with a
// missing or wrong key) and the route returns without doing anything.
export function guard(
  req: NextApiRequest,
  res: NextApiResponse,
  route: string,
  limit: Limit,
  { auth = true }: { auth?: boolean } = {},
): boolean {
  if (PUBLIC_MODE && CLOSED_WHEN_PUBLIC.has(route)) {
    res.status(403).json({ error: "This store is public, so its demo controls are switched off." });
    return false;
  }
  const isPublicAi = PUBLIC_MODE && limit === LIMITS.ai;
  const now = Date.now();
  const client = clientAddress(req);
  const retry = isPublicAi
    ? Math.max(
        count(`${route}|${client}`, limit.perClient, now),
        count(`public-ai|${client}`, PUBLIC_AI_PER_MINUTE.perClient, now),
        count("public-ai|*", PUBLIC_AI_PER_MINUTE.total, now),
      )
    : Math.max(
        count(`${route}|${client}`, limit.perClient, now),
        count(`${route}|*`, limit.total, now),
      );
  if (retry) {
    res.setHeader("Retry-After", String(retry));
    res.status(429).json({ error: "Too many requests. Try again in a moment." });
    return false;
  }
  if (!auth) return true;

  const expected = process.env.DEMO_API_SECRET;
  if (!expected) {
    if (process.env.NODE_ENV === "production") {
      res.status(503).json({ error: "This store has no demo key, so this route is closed." });
      return false;
    }
    if (!warnedOpen) {
      warnedOpen = true;
      console.warn("DEMO_API_SECRET is not set — the API routes are open (allowed outside production)");
    }
    return true;
  }
  if (!demoKeyMatches(req.headers[DEMO_KEY_HEADER], expected)) {
    res.status(401).json({ error: `Missing or wrong ${DEMO_KEY_HEADER} header` });
    return false;
  }
  if (isPublicAi) {
    const over = countDaily(client, now);
    if (over) {
      res.status(429).json({ error: DAILY_MESSAGES[over] });
      return false;
    }
  }
  return true;
}

// A string field of at most max characters, or null when the field is not a
// string or is too long. Too long is refused rather than cut, so a route
// never quietly works on half of what it was sent.
export function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}
