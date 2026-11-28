import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { fakeRoblox, type FakeRoblox } from "./fake-roblox";

const allow: RateLimit = { limit: async () => ({ success: true }) };
const deny: RateLimit = { limit: async () => ({ success: false }) };

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

let roblox: FakeRoblox;
let clock = 1_800_000_000_000;
let token: string;
let address: string;

beforeEach(() => {
  // An hour apart, so pairing tries and the places cache start over in each test.
  clock += 3_600_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  roblox = fakeRoblox();
  token = randomToken();
  address = `203.0.113.${Math.floor(Math.random() * 250)}:${crypto.randomUUID()}`;
});

afterEach(() => vi.restoreAllMocks());

interface Options {
  body?: BodyInit | object;
  token?: string | null;
  host?: string;
  ip?: string;
}

function send(
  method: string,
  path: string,
  options: Options = {},
  overrides: Partial<Env> = {},
): Promise<Response> {
  const headers = new Headers({ "cf-connecting-ip": options.ip ?? address });
  const bearer = options.token === undefined ? token : options.token;
  if (bearer !== null) headers.set("authorization", `Bearer ${bearer}`);
  const body =
    options.body === undefined ||
    typeof options.body === "string" ||
    options.body instanceof Uint8Array
      ? options.body
      : JSON.stringify(options.body);
  const request = new Request(`https://${options.host ?? "api.test"}${path}`, {
    method,
    headers,
    body: body as BodyInit | undefined,
  });
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], {
    ...env,
    TOKEN_LIMIT: allow,
    IP_LIMIT: allow,
    ...overrides,
  });
}

async function pairAs(
  userId: number,
  name = "Ana",
  code = "ABC234",
): Promise<Response> {
  roblox.maps["tokio-pair"].set(code, { v: 1, userId, name });
  return send("POST", "/v1/roblox/pair", { body: { code } });
}

const message = (extra: object = {}) =>
  JSON.stringify({ v: 1, gen: 1, stop: true, ...extra });

describe("hosts and routes", () => {
  it("passes other hosts to their origin untouched", async () => {
    const res = await send("POST", "/v1/roblox/publish", {
      host: "www.ialfaro.dev",
      body: "x",
    });
    expect(await res.text()).toBe("from the origin");
    expect(roblox.passedOn).toHaveLength(1);
    expect(roblox.passedOn[0]!.url).toBe(
      "https://www.ialfaro.dev/v1/roblox/publish",
    );
    expect(roblox.passedOn[0]!.headers.get("authorization")).toBe(
      `Bearer ${token}`,
    );
    expect(roblox.calls).toBe(0);
  });

  it("answers unknown routes with 404 and wrong methods with 405", async () => {
    const missing = await send("GET", "/v1/roblox/nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
    const wrong = await send("GET", "/v1/roblox/publish");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
  });

  it("sends no CORS headers", async () => {
    const res = await send("GET", "/v1/roblox/places", { token: null });
    expect(
      [...res.headers.keys()].filter((k) => k.startsWith("access-control")),
    ).toEqual([]);
  });
});

describe("POST /pair", () => {
  it("pairs with a code and returns the player", async () => {
    const res = await pairAs(123456789);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: 123456789, name: "Ana" });
    expect(roblox.maps["tokio-pair"].has("ABC234")).toBe(false);
  });

  it("accepts a code typed in lower case", async () => {
    roblox.maps["tokio-pair"].set("XYZ789", { v: 1, userId: 5, name: "Bo" });
    const res = await send("POST", "/v1/roblox/pair", {
      body: { code: "xyz789" },
    });
    expect(res.status).toBe(200);
  });

  it("reads a value stored as a JSON string", async () => {
    roblox.maps["tokio-pair"].set(
      "XYZ789",
      JSON.stringify({ v: 1, userId: 5, name: "Bo" }),
    );
    const res = await send("POST", "/v1/roblox/pair", {
      body: { code: "XYZ789" },
    });
    expect(await res.json()).toEqual({ userId: 5, name: "Bo" });
  });

  it("answers 404 for an unknown or expired code, and for one outside the alphabet", async () => {
    for (const code of ["ABC234", "ABC0O1", "AB"]) {
      const res = await send("POST", "/v1/roblox/pair", { body: { code } });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "code_not_found" });
    }
  });

  it("doesn't take a used code again", async () => {
    expect((await pairAs(7)).status).toBe(200);
    const again = await send("POST", "/v1/roblox/pair", {
      body: { code: "ABC234" },
      token: randomToken(),
    });
    expect(again.status).toBe(404);
  });

  it("answers 400 for a body without a code", async () => {
    for (const body of ["not json", { code: 1 }, []]) {
      expect((await send("POST", "/v1/roblox/pair", { body })).status).toBe(
        400,
      );
    }
  });

  it("needs a well-formed token", async () => {
    for (const bad of [null, "short", `${"a".repeat(42)}!`]) {
      const res = await send("POST", "/v1/roblox/pair", {
        token: bad,
        body: { code: "ABC234" },
      });
      expect(res.status).toBe(401);
    }
  });

  it("replaces what the token was paired to", async () => {
    await pairAs(1, "Ana", "AAAAAA");
    await pairAs(2, "Bo", "BBBBBB");
    expect(
      (await send("POST", "/v1/roblox/publish", { body: message() })).status,
    ).toBe(204);
    expect(roblox.published.map((p) => p.topic)).toEqual(["tokio.2"]);
  });

  it("allows 10 tries an hour per token", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await send("POST", "/v1/roblox/pair", {
        body: { code: "ZZZZZZ" },
        ip: `ip${i}`,
      });
      expect(res.status).toBe(404);
    }
    const res = await send("POST", "/v1/roblox/pair", {
      body: { code: "ZZZZZZ" },
      ip: "other",
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    clock += 3_600_000;
    expect(
      (await send("POST", "/v1/roblox/pair", { body: { code: "ZZZZZZ" } }))
        .status,
    ).toBe(404);
  });

  it("allows 10 tries an hour per IP", async () => {
    for (let i = 0; i < 10; i++) {
      await send("POST", "/v1/roblox/pair", {
        body: { code: "ZZZZZZ" },
        token: randomToken(),
      });
    }
    const res = await send("POST", "/v1/roblox/pair", {
      body: { code: "ZZZZZZ" },
      token: randomToken(),
    });
    expect(res.status).toBe(429);
  });

  it("counts every IPv6 address of a /64 as one IP", async () => {
    for (let i = 0; i < 10; i++) {
      await send("POST", "/v1/roblox/pair", {
        body: { code: "ZZZZZZ" },
        token: randomToken(),
        ip: `2001:db8:0:7::${(i + 1).toString(16)}`,
      });
    }
    const res = await send("POST", "/v1/roblox/pair", {
      body: { code: "ZZZZZZ" },
      token: randomToken(),
      ip: "2001:0db8:0000:0007:ffff:ffff:ffff:ffff",
    });
    expect(res.status).toBe(429);
  });
});

describe("DELETE /pair", () => {
  it("unpairs, and answers 204 when there was nothing to unpair", async () => {
    await pairAs(9);
    expect((await send("DELETE", "/v1/roblox/pair")).status).toBe(204);
    expect(
      (await send("POST", "/v1/roblox/publish", { body: message() })).status,
    ).toBe(401);
    expect((await send("DELETE", "/v1/roblox/pair")).status).toBe(204);
  });
});

describe("POST /publish", () => {
  it("publishes the body unchanged to the paired player's topic only", async () => {
    await pairAs(123);
    const body = message({ topic: "tokio.999", userId: 999 });
    expect((await send("POST", "/v1/roblox/publish", { body })).status).toBe(
      204,
    );
    expect(roblox.published).toEqual([{ topic: "tokio.123", message: body }]);
  });

  it("answers 401 for a token that isn't paired", async () => {
    const res = await send("POST", "/v1/roblox/publish", { body: message() });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(roblox.published).toEqual([]);
  });

  it("counts the 1024-byte limit in UTF-8 bytes", async () => {
    await pairAs(1);
    const room = 1024 - message({ text: "" }).length;
    // "é" is 2 bytes: 1024 bytes fit, 1025 don't, though both are well under 1024 characters.
    const pad = room % 2 ? "a" : "";
    const fits = message({ text: pad + "é".repeat(Math.floor(room / 2)) });
    const over = message({ text: pad + "é".repeat(Math.floor(room / 2) + 1) });
    expect(new TextEncoder().encode(fits).length).toBe(1024);
    expect(over.length).toBeLessThan(1024);
    expect(
      (await send("POST", "/v1/roblox/publish", { body: fits })).status,
    ).toBe(204);
    const res = await send("POST", "/v1/roblox/publish", { body: over });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large" });
  });

  it("takes only a JSON object with v: 1", async () => {
    await pairAs(1);
    for (const body of ['{"v":2}', '{"gen":1}', "[1]", "not json", '"v"']) {
      const res = await send("POST", "/v1/roblox/publish", { body });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request" });
    }
    expect(roblox.published).toEqual([]);
  });

  it("answers 429 over its rate limit", async () => {
    await pairAs(1);
    const res = await send(
      "POST",
      "/v1/roblox/publish",
      { body: message() },
      { TOKEN_LIMIT: deny },
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("10");
  });

  it("passes Roblox's 429 on with its retry-after, or 1 without one", async () => {
    await pairAs(1);
    roblox.fail = () =>
      new Response(null, { status: 429, headers: { "retry-after": "7" } });
    const res = await send("POST", "/v1/roblox/publish", { body: message() });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(res.headers.get("retry-after")).toBe("7");
    roblox.fail = () => new Response(null, { status: 429 });
    const bare = await send("POST", "/v1/roblox/publish", { body: message() });
    expect(bare.headers.get("retry-after")).toBe("1");
  });

  it("answers 502 when Roblox fails, times out, can't be reached or refuses our key", async () => {
    await pairAs(1);
    const failures: (() => Response)[] = [
      () => new Response(null, { status: 503 }),
      () => new Response(null, { status: 403 }),
      () => {
        throw new DOMException("timed out", "TimeoutError");
      },
      () => {
        throw new TypeError("network");
      },
    ];
    for (const fail of failures) {
      roblox.fail = fail;
      const res = await send("POST", "/v1/roblox/publish", { body: message() });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: "upstream" });
    }
  });
});

describe("GET /heartbeat", () => {
  it("returns the player's heartbeat as it is", async () => {
    await pairAs(55);
    const beat = {
      v: 1,
      place: 1234567890,
      results: [{ id: "k2f9-41", steps: [{ ok: true }] }],
    };
    roblox.maps.tokio.set("55", beat);
    roblox.maps.tokio.set("56", { v: 1, place: 1 });
    const res = await send("GET", "/v1/roblox/heartbeat");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(beat);
  });

  it("answers 404 not_in_game without one", async () => {
    await pairAs(55);
    const res = await send("GET", "/v1/roblox/heartbeat");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_in_game" });
  });

  it("answers 401 for a token that isn't paired", async () => {
    expect((await send("GET", "/v1/roblox/heartbeat")).status).toBe(401);
  });
});

describe("GET /places", () => {
  const place = (name: string) => ({
    v: 1,
    kit: "0.1.0",
    name,
    models: [],
    tools: [],
    events: [],
  });

  it("lists every page of tokio-places without a token, and caches it for 60 s", async () => {
    roblox.maps["tokio-places"].set("111", place("Runner"));
    roblox.maps["tokio-places"].set("222", JSON.stringify(place("Tower")));
    roblox.maps["tokio-places"].set("333", place("Obby"));
    const res = await send("GET", "/v1/roblox/places", { token: null });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("max-age=60");
    expect(await res.json()).toEqual({
      places: [
        { placeId: 111, ...place("Runner") },
        { placeId: 222, ...place("Tower") },
        { placeId: 333, ...place("Obby") },
      ],
    });
    expect(roblox.calls).toBe(2);

    roblox.maps["tokio-places"].delete("333");
    clock += 59_000;
    const cached = (await (await send("GET", "/v1/roblox/places")).json()) as {
      places: [];
    };
    expect(cached.places).toHaveLength(3);
    expect(roblox.calls).toBe(2);

    clock += 1_000;
    const fresh = (await (await send("GET", "/v1/roblox/places")).json()) as {
      places: [];
    };
    expect(fresh.places).toHaveLength(2);
  });

  it("answers 429 over its per-IP limit", async () => {
    const res = await send("GET", "/v1/roblox/places", {}, { IP_LIMIT: deny });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });
});

describe("logs", () => {
  it("keep only the route, the status, the time and Roblox's status", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) =>
      lines.push(line),
    );
    vi.spyOn(console, "error").mockImplementation((line: string) =>
      lines.push(line),
    );

    await pairAs(987654321, "SecretName", "QWERTY");
    roblox.maps.tokio.set("987654321", { v: 1, place: 4242424242 });
    await send("POST", "/v1/roblox/publish", {
      body: message({ text: "PrivateText" }),
    });
    await send("GET", "/v1/roblox/heartbeat");
    await send("POST", "/v1/roblox/publish", { body: "not json PrivateText" });

    expect(lines).toHaveLength(4);
    for (const line of lines) {
      expect(Object.keys(JSON.parse(line))).toEqual([
        "route",
        "status",
        "ms",
        "roblox",
      ]);
    }
    const all = lines.join("\n");
    for (const secret of [
      "SecretName",
      "QWERTY",
      "987654321",
      "PrivateText",
      "4242424242",
      token,
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(JSON.parse(lines[0]!)).toEqual({
      route: "POST /v1/roblox/pair",
      status: 200,
      ms: 0,
      roblox: 200,
    });
  });
});
