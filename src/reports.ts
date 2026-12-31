// The website's report page: checks the visitor with Turnstile and opens the
// report as an issue, as our GitHub App.
import { Fail, type Trace } from "./roblox";

export const SITEVERIFY =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const GITHUB = "https://api.github.com";
const TIMEOUT_MS = 8000;

export interface ReportsEnv {
  /** The website, the only one whose pages may send reports. */
  SITE_ORIGIN: string;
  /** Where the issues go: owner/name. */
  GITHUB_REPO: string;
  /** Our GitHub App, installed on that repository alone, with Issues: write. */
  GITHUB_APP_ID: string;
  GITHUB_INSTALLATION_ID: string;
  /** Its private key, as a PKCS#8 PEM. */
  GITHUB_PRIVATE_KEY: string;
  TURNSTILE_SECRET: string;
}

// Tokio's report.txt (MAX_REPORT in tokio's src/main/logger). An issue's body
// holds 65,536 characters, and escaping can double what's typed.
const MAX_LOGS = 40_000;
const SYSTEMS = ["Windows", "macOS", "Linux"];

export type Report = { title: string; text: string } & (
  | { kind: "bug"; system: string; version: string; logs: string }
  | { kind: "feature"; why: string }
);

/** The report in a request's body, trimmed; 400 when a field is missing, too long or unknown. */
export function parseReport(body: Record<string, unknown>): Report {
  const field = (name: string, max: number, required = true): string => {
    const value = body[name] ?? "";
    if (typeof value !== "string") throw new Fail(400, "bad_request");
    const text = clean(value);
    if (text.length > max || (required && !text))
      throw new Fail(400, "bad_request");
    return text;
  };
  const base = {
    title: field("title", 100).replace(/\s+/g, " "),
    text: field("text", 5000),
  };
  if (body.kind === "feature")
    return { ...base, kind: "feature", why: field("why", 2000, false) };
  const system = field("system", 10);
  if (body.kind !== "bug" || !SYSTEMS.includes(system))
    throw new Fail(400, "bad_request");
  return {
    ...base,
    kind: "bug",
    system,
    version: field("version", 40, false),
    logs: field("logs", MAX_LOGS, false),
  };
}

// No control characters but line breaks and tabs, and none that hide or
// reorder text
const clean = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{C}\n\t\u200D]/gu, "")
    .trim();

/**
 * Text as GitHub shows it word for word. Anyone can write it and our App
 * posts it, so it can't hold a picture, HTML, a link that hides its address, or
 * a mention, which would notify people. A plain web address stays a link.
 */
export const literal = (text: string) =>
  text
    .split(/(https?:\/\/[^\s<>()[\]"'`\\*|]+)/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/[\\`*_[\]<>~|&]/g, "\\$&")
            // Headings, lists and rules at a line's start
            .replace(
              /^([ \t]*)([#+=-]|\d+(?=[.)](?:\s|$)))/gm,
              (_, space, mark) =>
                /\d/.test(mark) ? `${space}${mark}\\` : `${space}\\${mark}`,
            )
            // GitHub links these after reading the Markdown, so a backslash
            // doesn't stop it: an invisible space does
            .replace(/[@#](?=\w)/g, "$&\u200B")
            .replace(/\bGH-(?=\d)/gi, "$&\u200B"),
    )
    .join("");

/** Logs, folded, in a code block, where GitHub links and formats nothing. */
function foldedLogs(logs: string): string {
  // Longer than any run of backticks inside, so nothing closes it early
  const runs = logs.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  return `<details>\n<summary>Logs</summary>\n\n${fence}text\n${logs}\n${fence}\n\n</details>`;
}

/** The issue, under the same headings as the repository's issue forms. */
export function issueOf(report: Report) {
  const bug = report.kind === "bug";
  const sections = bug
    ? [
        ["What happened?", report.text],
        ["Tokio version", report.version],
        ["Operating system", report.system],
      ]
    : [
        ["Describe the solution you'd like", report.text],
        ["What would you use it for?", report.why],
      ];
  return {
    title: `${bug ? "[Bug]" : "[FR]"}: ${report.title}`,
    body: [
      ...sections.map(
        ([heading, text]) =>
          `### ${heading}\n\n${text ? literal(text) : "_No response_"}`,
      ),
      ...(report.kind === "bug" && report.logs
        ? [foldedLogs(report.logs)]
        : []),
      "---\n_Sent from the website's report page. Its author gets no notifications, only this issue's link._",
    ].join("\n\n"),
    labels: [bug ? "bug" : "enhancement"],
    // As the issue forms do, so it's notified
    assignees: ["akuqt"],
  };
}

async function post(
  url: string,
  init: { headers?: Record<string, string>; body: unknown },
): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...init.headers },
      body: JSON.stringify(init.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Fail(502, "upstream");
  }
}

/** Checks a Turnstile token, which works once; 403 when it isn't good. */
export async function verifyVisitor(
  env: ReportsEnv,
  token: unknown,
): Promise<void> {
  if (typeof token !== "string" || !token || token.length > 2048)
    throw new Fail(403, "check_failed");
  const res = await post(SITEVERIFY, {
    body: { secret: env.TURNSTILE_SECRET, response: token },
  });
  if (!res.ok) throw new Fail(502, "upstream");
  const { success } = await res.json<{ success?: boolean }>();
  if (success !== true) throw new Fail(403, "check_failed");
}

const base64url = (data: ArrayBuffer | string) =>
  btoa(
    typeof data === "string"
      ? data
      : String.fromCharCode(...new Uint8Array(data)),
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The App's own token, good for a few minutes, which only makes installation tokens. */
async function appToken(env: ReportsEnv): Promise<string> {
  const der = atob(env.GITHUB_PRIVATE_KEY.replace(/-----[^-]+-----|\s/g, ""));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(der, (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  // A minute back, for a clock that runs ahead of GitHub's
  const claims = { iat: now - 60, exp: now + 300, iss: env.GITHUB_APP_ID };
  const head = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(head),
  );
  return `${head}.${base64url(signature)}`;
}

/** Opens the issue and returns its number and address. */
export async function openIssue(
  env: ReportsEnv,
  trace: Trace,
  report: Report,
): Promise<{ number: number; url: string }> {
  const github = async <T>(path: string, token: string, body: unknown) => {
    const res = await post(`${GITHUB}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "tokio-api",
        "x-github-api-version": "2022-11-28",
      },
      body,
    });
    trace.github = res.status;
    if (!res.ok) throw new Fail(502, "upstream");
    return res.json<T>();
  };
  const { token } = await github<{ token: string }>(
    `/app/installations/${env.GITHUB_INSTALLATION_ID}/access_tokens`,
    await appToken(env),
    {
      repositories: [env.GITHUB_REPO.split("/")[1]],
      permissions: { issues: "write" },
    },
  );
  const issue = await github<{ number: number; html_url: string }>(
    `/repos/${env.GITHUB_REPO}/issues`,
    token,
    issueOf(report),
  );
  return { number: issue.number, url: issue.html_url };
}
