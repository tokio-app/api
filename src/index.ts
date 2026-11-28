import {
  deleteItem,
  Fail,
  getItem,
  listItems,
  parseValue,
  publish,
  type RobloxEnv,
  type Trace,
} from "./roblox";

export interface Env extends RobloxEnv {
  /** The one host this Worker answers; every other host on the zone goes to its origin. */
  HOST: string;
  DB: D1Database;
  /** 20 per 10 s, keyed per route and token: a Test reads every 750 ms. */
  TOKEN_LIMIT: RateLimit;
  /** 30 per minute, keyed per IP. */
  IP_LIMIT: RateLimit;
}

const MAX_MESSAGE_BYTES = 1024;
const PAIR_TRIES_PER_HOUR = 10;
const PLACES_TTL_MS = 60_000;
const CODE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;

interface Call {
  request: Request;
  env: Env;
  trace: Trace;
}

type Handler = (call: Call) => Promise<Response>;

const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string) =>
  hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

/** The token's SHA-256 in hex; 401 when there's no well-formed token. */
async function tokenHash(request: Request): Promise<string> {
  const token = BEARER.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) throw new Fail(401, "unauthorized");
  return sha256(token);
}

async function pairedUser(env: Env, hash: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT user_id FROM pairings WHERE token_hash = ?",
  )
    .bind(hash)
    .first<{ user_id: number }>();
  if (!row) throw new Fail(401, "unauthorized");
  return row.user_id;
}

async function limit(
  binding: RateLimit,
  key: string,
  retryAfter: string,
): Promise<void> {
  if (!(await binding.limit({ key })).success)
    throw new Fail(429, "rate_limited", retryAfter);
}

/** The caller's address for per-IP limits: IPv6 by its /64, since one host can hold a whole /64. */
function ip(request: Request): string {
  const address = request.headers.get("cf-connecting-ip") ?? "";
  if (!address.includes(":")) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(zeros).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new Fail(400, "bad_request");
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** Counts a pairing try for the token and the IP (hashed) in this hour; 429 past 10 of either. */
async function countPairTry(
  env: Env,
  hash: string,
  request: Request,
): Promise<void> {
  const now = Date.now();
  const hour = Math.floor(now / 3_600_000);
  const bump = env.DB.prepare(
    "INSERT INTO pair_tries (key, hour, count) VALUES (?, ?, 1) ON CONFLICT (key, hour) DO UPDATE SET count = count + 1 RETURNING count",
  );
  const [, token, address] = await env.DB.batch<{ count: number }>([
    env.DB.prepare("DELETE FROM pair_tries WHERE hour < ?").bind(hour),
    bump.bind(`token:${hash}`, hour),
    bump.bind(`ip:${await sha256(ip(request))}`, hour),
  ]);
  const counts = [token, address].map((r) => r?.results[0]?.count ?? 0);
  if (counts.some((c) => c > PAIR_TRIES_PER_HOUR)) {
    throw new Fail(
      429,
      "rate_limited",
      String(Math.ceil((3_600_000 - (now % 3_600_000)) / 1000)),
    );
  }
}

const pair: Handler = async ({ request, env, trace }) => {
  const hash = await tokenHash(request);
  await countPairTry(env, hash, request);
  const body = await readJson(request);
  if (!isObject(body) || typeof body.code !== "string")
    throw new Fail(400, "bad_request");
  const code = body.code.toUpperCase();
  if (!CODE.test(code)) throw new Fail(404, "code_not_found");

  const item = await getItem(env, trace, "tokio-pair", code);
  if (item === undefined) throw new Fail(404, "code_not_found");
  if (
    !isObject(item) ||
    !Number.isSafeInteger(item.userId) ||
    (item.userId as number) <= 0 ||
    typeof item.name !== "string"
  ) {
    throw new Fail(502, "upstream");
  }
  // Whoever deletes the code first gets it, so a code pairs one install only.
  if (!(await deleteItem(env, trace, "tokio-pair", code)))
    throw new Fail(404, "code_not_found");

  await env.DB.prepare(
    "INSERT INTO pairings (token_hash, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (token_hash) DO UPDATE SET user_id = excluded.user_id, created_at = excluded.created_at",
  )
    .bind(hash, item.userId, Date.now())
    .run();
  return Response.json({ userId: item.userId, name: item.name });
};

const unpair: Handler = async ({ request, env }) => {
  const hash = await tokenHash(request);
  await env.DB.prepare("DELETE FROM pairings WHERE token_hash = ?")
    .bind(hash)
    .run();
  return new Response(null, { status: 204 });
};

const sendMessage: Handler = async ({ request, env, trace }) => {
  const hash = await tokenHash(request);
  await limit(env.TOKEN_LIMIT, `publish:${hash}`, "10");
  const userId = await pairedUser(env, hash);

  if (Number(request.headers.get("content-length")) > MAX_MESSAGE_BYTES)
    throw new Fail(413, "too_large");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_MESSAGE_BYTES) throw new Fail(413, "too_large");
  let text: string;
  let message: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
    message = JSON.parse(text);
  } catch {
    throw new Fail(400, "bad_request");
  }
  if (!isObject(message) || message.v !== 1) throw new Fail(400, "bad_request");

  // The topic comes from the pairing only, never from the body.
  await publish(env, trace, `tokio.${userId}`, text);
  return new Response(null, { status: 204 });
};

const heartbeat: Handler = async ({ request, env, trace }) => {
  const hash = await tokenHash(request);
  await limit(env.TOKEN_LIMIT, `heartbeat:${hash}`, "10");
  const userId = await pairedUser(env, hash);
  const item = await getItem(env, trace, "tokio", String(userId));
  if (item === undefined) throw new Fail(404, "not_in_game");
  return Response.json(item);
};

// shortcut: cached per isolate, so each isolate lists once a minute; move to the Cache API if Roblox's reads ever add up.
let placesCache: { at: number; body: string } | undefined;

const places: Handler = async ({ request, env, trace }) => {
  await limit(env.IP_LIMIT, `places:${ip(request)}`, "60");
  if (!placesCache || Date.now() - placesCache.at >= PLACES_TTL_MS) {
    const list = [];
    for (const { id, value } of await listItems(env, trace, "tokio-places")) {
      const placeId = Number(id);
      let item: unknown;
      try {
        item = parseValue(value);
      } catch {
        continue;
      }
      if (Number.isSafeInteger(placeId) && isObject(item))
        list.push({ ...item, placeId });
    }
    placesCache = { at: Date.now(), body: JSON.stringify({ places: list }) };
  }
  return new Response(placesCache.body, {
    headers: {
      "content-type": "application/json",
      "cache-control": "max-age=60",
    },
  });
};

const ROUTES: Record<string, Record<string, Handler>> = {
  "/v1/roblox/pair": { POST: pair, DELETE: unpair },
  "/v1/roblox/publish": { POST: sendMessage },
  "/v1/roblox/heartbeat": { GET: heartbeat },
  "/v1/roblox/places": { GET: places },
};

const error = (status: number, code: string, headers?: HeadersInit) =>
  Response.json({ error: code }, { status, headers });

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname !== env.HOST) return fetch(request);

    const started = Date.now();
    const trace: Trace = { roblox: null };
    const methods = ROUTES[url.pathname];
    const handler = methods?.[request.method];
    let response: Response;
    try {
      if (!methods) response = error(404, "not_found");
      else if (!handler)
        response = error(405, "method_not_allowed", {
          allow: Object.keys(methods).join(", "),
        });
      else response = await handler({ request, env, trace });
    } catch (e) {
      if (e instanceof Fail) {
        response = error(
          e.status,
          e.code,
          e.retryAfter ? { "retry-after": e.retryAfter } : undefined,
        );
      } else {
        // Only the error's name: its message could quote a value.
        console.error(
          JSON.stringify({ error: e instanceof Error ? e.name : "unknown" }),
        );
        response = error(500, "internal");
      }
    }
    // Never a body, a token, a code, a name or a user id.
    console.log(
      JSON.stringify({
        route: methods ? `${request.method} ${url.pathname}` : "unknown",
        status: response.status,
        ms: Date.now() - started,
        roblox: trace.roblox,
      }),
    );
    return response;
  },
} satisfies ExportedHandler<Env>;
