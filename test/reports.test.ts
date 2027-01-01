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
import { GITHUB, literal, SITEVERIFY, UPLOADS } from "../src/reports";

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
let upload: () => Response;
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
      body:
        init?.body instanceof ReadableStream
          ? await new Response(init.body).arrayBuffer()
          : JSON.parse(String(init?.body)),
    });
    const answer = url.startsWith(UPLOADS) ? upload : answers[url];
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
          ? typeof body === "string" || body instanceof Blob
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
      type: "Bug",
    });
    expect(issue().body).toContain(
      "### What happened?\n\nAlerts show but don't sound.",
    );
    expect(issue().body).toContain("### Tokio version\n\n0.7.6-beta.1");
    expect(issue().body).toContain("### Operating system\n\nWindows");
  });

  it("says what was left empty", async () => {
    await send({ ...bug, version: "" });
    expect(issue().body).toContain("### Tokio version\n\n_No response_");
  });

  it("opens an idea under its own form's heading", async () => {
    expect((await send(feature)).status).toBe(201);
    expect(issue()).toMatchObject({
      title: "[FR]: Pause with a gift",
      labels: ["enhancement"],
      type: "Feature",
    });
    expect(issue().body).toContain(
      "### Describe the solution you'd like\n\nA gift that pauses the timer.",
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
      { ...bug, title: "a".repeat(71) },
      { ...bug, system: "TempleOS" },
      { ...bug, kind: "other" },
      { ...bug, version: 7 },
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

  it("doesn't count a person's tries past their own limit against everyone", async () => {
    for (let i = 0; i < 40; i++) await send(bug);
    expect((await send(bug, { ip: "198.51.100.1" })).status).toBe(201);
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

describe("a report's images and video", () => {
  const RELEASE = `${GITHUB}/repos/tokio-app/files/releases`;
  const PAGE = "https://github.com/tokio-app/files/releases/tag/x";
  const bytes = (start: string, size: number) => {
    const file = new Uint8Array(size).fill(120);
    file.set(Uint8Array.from(start, (c) => c.charCodeAt(0)));
    return file;
  };
  const jpg = { kind: "jpg", file: bytes("\xFF\xD8\xFF\xE0", 5000) };
  const mp4 = { kind: "mp4", file: bytes("\0\0\0 ftypisom", 9000) };
  const uploads = () => sent.filter((s) => s.url.startsWith(UPLOADS));
  const withFiles = (
    files: { kind: string; file: Uint8Array; size?: number }[],
    report: object = bug,
  ) =>
    send(
      new Blob([
        JSON.stringify({
          ...report,
          files: files.map(({ kind, file, size }) => ({
            kind,
            size: size ?? file.length,
          })),
        }),
        "\n",
        ...files.map(({ file }) => file),
      ]),
    );
  beforeEach(() => {
    answers[RELEASE] = () =>
      Response.json({ id: 9, html_url: PAGE }, { status: 201 });
    upload = () => Response.json({}, { status: 201 });
  });

  it("passes each on, byte for byte, with a token of their own", async () => {
    const res = await withFiles([jpg, mp4, jpg]);
    expect(res.status).toBe(201);

    const [one, two, three] = uploads();
    expect(one!.url).toBe(
      `${UPLOADS}/repos/tokio-app/files/releases/9/assets?name=1.jpg`,
    );
    expect(two!.url).toMatch(/name=2\.mp4$/);
    expect(two!.headers.get("content-type")).toBe("video/mp4");
    expect(two!.headers.get("authorization")).toBe("Bearer files-only");
    expect(new Uint8Array(one!.body)).toEqual(jpg.file);
    expect(new Uint8Array(two!.body)).toEqual(mp4.file);
    expect(new Uint8Array(three!.body)).toEqual(jpg.file);
    expect(issue().body).toContain(
      `### Images and videos\n\n[3 sent](${PAGE})`,
    );
    // The App never gets to write files
    expect(
      sent.find((s) => s.url.endsWith("/access_tokens"))!.body.permissions,
    ).toEqual({ issues: "write" });
  });

  it("takes a video of 50 MB, and none bigger", async () => {
    const big = (extra = 0) => ({
      kind: "mkv",
      file: bytes("\x1A\x45\xDF\xA3", 50 * 1024 * 1024 + extra),
    });
    expect((await withFiles([big()])).status).toBe(201);
    expect(uploads()[0]!.body.byteLength).toBe(50 * 1024 * 1024);
    expect((await withFiles([big(1)])).status).toBe(400);
  });

  it("still opens the issue when they can't be saved, and says so", async () => {
    const failed = "_1 sent, but they couldn't all be saved._";
    // Refused, cut short, and not what it says it is
    upload = () => new Response("expired", { status: 401 });
    expect((await withFiles([mp4], feature)).status).toBe(201);
    expect(issue().body).toContain(failed);
    upload = () => Response.json({}, { status: 201 });
    for (const file of [
      { ...mp4, size: 20_000 },
      { ...mp4, file: bytes("MZ", 9000) },
      { ...jpg, kind: "webm" },
    ]) {
      expect((await withFiles([file])).status).toBe(201);
      expect(sent.at(-1)!.body.body).toContain(failed);
    }
  });

  it("asks for no release without files", async () => {
    await send(bug);
    expect(sent.some((s) => s.url === RELEASE)).toBe(false);
    expect(issue().body).not.toContain("Images");
  });

  it("refuses other kinds, too many and too big, saving nothing", async () => {
    for (const files of [
      "x",
      [5],
      [null],
      [{ kind: "exe", size: 5 }],
      [{ kind: "constructor", size: 5 }],
      [{ kind: "jpg", size: 0 }],
      [{ kind: "jpg", size: 1.5 }],
      [{ kind: "jpg", size: 3 * 1024 * 1024 + 1 }],
      Array(4).fill({ kind: "jpg", size: 5 }),
      Array(2).fill({ kind: "mp4", size: 5 }),
    ])
      expect((await send({ ...bug, files })).status).toBe(400);
    await withFiles([jpg], { ...bug, token: "a-bot" });
    expect(sent.every((s) => s.url === SITEVERIFY)).toBe(true);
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
