// Roblox's Open Cloud: MessagingService publishes and MemoryStore sorted map items.

export const OPEN_CLOUD = "https://apis.roblox.com/cloud/v2/universes";
const TIMEOUT_MS = 5000;

export interface RobloxEnv {
  ROBLOX_API_KEY: string;
  ROBLOX_UNIVERSE_ID: string;
}

/** What one request saw of the services behind it, for its log line. Of Roblox: the last status, or how the call failed. */
export interface Trace {
  roblox: number | "timeout" | "network" | null;
  /** GitHub's last status, on the report route. */
  github?: number;
}

/** A failure the handler answers with `{ error: code }`. */
export class Fail extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: string,
  ) {
    super(code);
  }
}

/**
 * Calls Open Cloud and returns the response when it's a 2xx, or a 404 when `allow404`.
 * Roblox's 429 becomes ours with its `retry-after`; everything else is `upstream`.
 */
async function call(
  env: RobloxEnv,
  trace: Trace,
  method: string,
  path: string,
  body?: unknown,
  allow404 = false,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${OPEN_CLOUD}/${env.ROBLOX_UNIVERSE_ID}${path}`, {
      method,
      headers: {
        "x-api-key": env.ROBLOX_API_KEY,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    trace.roblox =
      e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network";
    throw new Fail(502, "upstream");
  }
  trace.roblox = res.status;
  if (res.ok || (allow404 && res.status === 404)) return res;
  if (res.status === 429) {
    throw new Fail(429, "rate_limited", res.headers.get("retry-after") ?? "1");
  }
  // 401/403 is a bad key on our side, 5xx is Roblox: neither is the caller's fault.
  throw new Fail(502, "upstream");
}

export async function publish(
  env: RobloxEnv,
  trace: Trace,
  topic: string,
  message: string,
): Promise<void> {
  await call(env, trace, "POST", ":publishMessage", { topic, message });
}

const itemPath = (map: string, item: string) =>
  `/memory-store/sorted-maps/${map}/items/${encodeURIComponent(item)}`;

/** The kit stores Luau tables, so values are JSON objects, but a JSON string is parsed too. */
export function parseValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Fail(502, "upstream");
  }
}

async function json(res: Response): Promise<Record<string, unknown>> {
  try {
    const data: unknown = await res.json();
    if (data && typeof data === "object")
      return data as Record<string, unknown>;
  } catch {
    // falls through
  }
  throw new Fail(502, "upstream");
}

/** An item's value, or `undefined` when there's no such item (or it expired). */
export async function getItem(
  env: RobloxEnv,
  trace: Trace,
  map: string,
  item: string,
): Promise<unknown> {
  const res = await call(
    env,
    trace,
    "GET",
    itemPath(map, item),
    undefined,
    true,
  );
  if (res.status === 404) return undefined;
  return parseValue((await json(res)).value);
}

/** Deletes an item; false when it was already gone. */
export async function deleteItem(
  env: RobloxEnv,
  trace: Trace,
  map: string,
  item: string,
): Promise<boolean> {
  const res = await call(
    env,
    trace,
    "DELETE",
    itemPath(map, item),
    undefined,
    true,
  );
  return res.status !== 404;
}

const MAX_PAGES = 50;

/** Every item of a sorted map, following its pages. */
export async function listItems(
  env: RobloxEnv,
  trace: Trace,
  map: string,
): Promise<{ id: string; value: unknown }[]> {
  const items: { id: string; value: unknown }[] = [];
  let pageToken = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = `?maxPageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const data = await json(
      await call(
        env,
        trace,
        "GET",
        `/memory-store/sorted-maps/${map}/items${query}`,
      ),
    );
    for (const item of Array.isArray(data.items) ? data.items : []) {
      if (item && typeof item.id === "string")
        items.push({ id: item.id, value: item.value });
    }
    pageToken =
      typeof data.nextPageToken === "string" ? data.nextPageToken : "";
    if (!pageToken) break;
  }
  return items;
}
