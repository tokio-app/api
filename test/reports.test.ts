import { env } from "cloudflare:test";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import worker, { type Env } from "../src/index";
import { GITHUB, literal, SITEVERIFY } from "../src/reports";

const allow: RateLimit = { limit: async () => ({ success: true }) };
const SITE = "https://site.test";
const ISSUE = "https://github.com/tokio-app/test/issues/12";

let keys: CryptoKeyPair;
let pem: string;
beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = (await crypto.subtle.exportKey(
    "pkcs8",
    keys.privateKey,
  )) as ArrayBuffer;
  const text = btoa(String.fromCharCode(...new Uint8Array(der)));
  pem = `-----BEGIN PRIVATE KEY-----\n${text.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
});

interface Sent {
  url: string;
  headers: Headers;
  body: any;
}
let sent: Sent[];
let logged: string[];
let answers: Record<string, () => Response>;
let clock = 1_900_000_000_000;
let address: string;

beforeEach(() => {
  // An hour apart, so the counts start over in each test
  clock += 3_600_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  logged = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    logged.push(line);
  });
  address = `203.0.113.${Math.floor(Math.random() * 250)}`;
  sent = [];
  answers = {
    [SITEVERIFY]: () =>
      Response.json({ success: sent.at(-1)!.body.response === "a-person" }),
    [`${GITHUB}/app/installations/8/access_tokens`]: () =>
      Response.json({ token: "installation" }, { status: 201 }),
    [`${GITHUB}/repos/tokio-app/test/issues`]: () =>
      Response.json({ number: 12, html_url: ISSUE, id: 1 }, { status: 201 }),
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    sent.push({
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    const answer = answers[url];
    if (!answer) throw new Error(`unexpected fetch ${url}`);
    return answer();
  });
});
afterEach(() => vi.restoreAllMocks());

const bug = {
  kind: "bug",
  title: "No sound in OBS",
  text: "Alerts show but don't sound.",
  system: "Windows",
  version: "0.7.6-beta.1",
  token: "a-person",
};
const feature = {
  kind: "feature",
  title: "Pause with a gift",
  text: "A gift that pauses the timer.",
  why: "",
  token: "a-person",
};

const send = (
  body: unknown,
  { method = "POST", origin = SITE, ip = address } = {},
  overrides: Partial<Env> = {},
) =>
  worker.fetch(
    new Request("https://api.test/v1/reports", {
      method,
      headers: {
        origin,
        "cf-connecting-ip": ip,
        "content-type": "application/json",
      },
      body:
        method === "POST"
          ? typeof body === "string"
            ? body
            : JSON.stringify(body)
          : undefined,
    }) as Parameters<typeof worker.fetch>[0],
    {
      ...env,
      TOKEN_LIMIT: allow,
      IP_LIMIT: allow,
      GITHUB_PRIVATE_KEY: pem,
      ...overrides,
    },
  );
const issue = () => sent.find((s) => s.url.endsWith("/issues"))?.body;

describe("POST /reports", () => {
  it("opens a problem as an issue, under the issue form's headings", async () => {
    const res = await send(bug);

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ number: 12, url: ISSUE });
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(issue()).toMatchObject({
      title: "[Bug]: No sound in OBS",
      labels: ["bug"],
    });
    expect(issue().body).toContain(
      "### What happened?\n\nAlerts show but don't sound.",
    );
    expect(issue().body).toContain("### Tokio version\n\n0.7.6-beta.1");
    expect(issue().body).toContain("### Operating system\n\nWindows");
  });

  it("opens a request, saying what was left empty", async () => {
    expect((await send(feature)).status).toBe(201);
    expect(issue()).toMatchObject({
      title: "[FR]: Pause with a gift",
      labels: ["enhancement"],
    });
    expect(issue().body).toContain(
      "### What would you use it for?\n\n_No response_",
    );
  });

  it("folds the logs in a code block nothing inside can close", async () => {
    const logs = "[error] @someone #5 <b>\n```\n````\nend </details>";
    expect((await send({ ...bug, logs })).status).toBe(201);
    expect(issue().body).toContain(
      `<summary>Logs</summary>\n\n\`\`\`\`\`text\n${logs}\n\`\`\`\`\`\n\n</details>`,
    );
    await send(bug);
    expect(sent.at(-1)!.body.body).not.toContain("<summary>");
  });

  it("fits the longest report in an issue", async () => {
    await send({ ...bug, text: "*".repeat(5000), logs: "x".repeat(40_000) });
    expect(issue().body.length).toBeLessThan(65_536);
    expect((await send({ ...bug, logs: "x".repeat(40_001) })).status).toBe(400);
  });

  it("signs in as the App, with a token for that repository's issues only", async () => {
    await send(bug);
    const [check, access, created] = sent;

    expect(check!.body).toEqual({
      secret: "test-secret",
      response: "a-person",
    });
    expect(access!.body).toEqual({
      repositories: ["test"],
      permissions: { issues: "write" },
    });
    const jwt = access!.headers.get("authorization")!.replace("Bearer ", "");
    const [head, claims, signature] = jwt.split(".") as [
      string,
      string,
      string,
    ];
    const bytes = (text: string) =>
      Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
        c.charCodeAt(0),
      );
    expect(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        keys.publicKey,
        bytes(signature),
        new TextEncoder().encode(`${head}.${claims}`),
      ),
    ).toBe(true);
    const { iss, iat, exp } = JSON.parse(
      new TextDecoder().decode(bytes(claims)),
    );
    expect(iss).toBe("7");
    // GitHub refuses more than 10 minutes
    expect(exp - iat).toBeLessThanOrEqual(600);
    expect(created!.headers.get("authorization")).toBe("Bearer installation");
  });

  it("refuses what isn't a person, opening nothing", async () => {
    for (const token of ["a-bot", "", undefined, 5]) {
      const res = await send({ ...bug, token });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "check_failed" });
    }
    expect(issue()).toBeUndefined();
  });

  it("refuses a missing, long or unknown field before it asks anyone", async () => {
    const bad = [
      { ...bug, title: "  " },
      { ...bug, text: "" },
      { ...bug, text: "a".repeat(5001) },
      { ...bug, title: "a".repeat(101) },
      { ...bug, system: "TempleOS" },
      { ...bug, kind: "other" },
      { ...bug, version: 7 },
      { ...feature, why: "a".repeat(2001) },
      [],
      "{",
    ];
    for (const body of bad) expect((await send(body)).status).toBe(400);
    expect((await send({ ...bug, text: "a".repeat(300_000) })).status).toBe(
      413,
    );
    expect(sent).toEqual([]);
  });

  it("takes reports from the website's pages only", async () => {
    const res = await send(bug, { origin: "https://elsewhere.test" });
    expect(res.status).toBe(403);
    // So the browser doesn't let that page read it either
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(sent).toEqual([]);

    const asked = await send(null, { method: "OPTIONS" });
    expect(asked.status).toBe(204);
    expect(asked.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(asked.headers.get("access-control-allow-headers")).toBe(
      "content-type",
    );
  });

  it("takes 5 an hour from one address, and says when to try again", async () => {
    for (let i = 0; i < 5; i++) expect((await send(bug)).status).toBe(201);
    const res = await send(bug);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await send(bug, { ip: "198.51.100.1" })).status).toBe(201);

    clock += 3_600_000;
    expect((await send(bug)).status).toBe(201);
  });

  it("takes 30 an hour from everyone, and a bot's tries don't count", async () => {
    for (let i = 0; i < 40; i++)
      await send({ ...bug, token: "a-bot" }, { ip: `192.0.2.${i}` });
    for (let i = 0; i < 30; i++)
      expect((await send(bug, { ip: `198.51.100.${i}` })).status).toBe(201);
    expect((await send(bug, { ip: "198.51.100.200" })).status).toBe(429);
  });

  it("says when GitHub or the check fails, and logs nothing that was typed", async () => {
    for (const url of Object.keys(answers)) {
      const before = answers[url]!;
      answers[url] = () => new Response("no", { status: 500 });
      const res = await send(bug);
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: "upstream" });
      expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
      answers[url] = before;
    }
    const lines = logged.join("\n");
    expect(lines).toContain('"github":500');
    expect(lines).not.toMatch(/sound|OBS|203\.0/);
  });
});

describe("literal", () => {
  it("leaves plain text and addresses as they are", () => {
    const text =
      "It's at 50%, e.g. (a - b) + c.\nSee https://youtu.be/a_b-c?t=1&x=2 now";
    expect(literal(text)).toBe(text);
  });

  it("disarms pictures, links, HTML and formatting", () => {
    expect(literal("![x](https://a.b/c.png)")).toBe(
      "!\\[x\\](https://a.b/c.png)",
    );
    expect(literal("<img src=x> `a` *b* ~c~ |d|")).toBe(
      "\\<img src=x\\> \\`a\\` \\*b\\* \\~c\\~ \\|d\\|",
    );
    // A backslash of theirs can't undo ours
    expect(literal("\\[a](b)")).toBe("\\\\\\[a\\](b)");
  });

  it("keeps headings, lists and rules as the characters typed", () => {
    expect(literal("### Tokio version\n- a\n  2. b\n---\na-b 3.5 = 4")).toBe(
      "\\### Tokio version\n\\- a\n  2\\. b\n\\---\na-b 3.5 = 4",
    );
    expect(literal("0.7.6 for $5")).toBe("0.7.6 for $5");
  });

  it("notifies no one and links no issue", () => {
    expect(literal("@someone tokio-app/tokio#5 GH-5 a @ b")).toBe(
      "@\u200Bsomeone tokio-app/tokio#\u200B5 GH-\u200B5 a @ b",
    );
  });

  it("drops characters that hide or reorder text", async () => {
    await send({ ...bug, title: "a\u202Eb\u0000\nc", text: "1\r\n2 👩‍💻" });
    expect(issue().title).toBe("[Bug]: ab c");
    expect(issue().body).toContain("1\n2 👩‍💻");
  });
});
