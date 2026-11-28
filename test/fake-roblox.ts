import { vi } from "vitest";
import { OPEN_CLOUD } from "../src/roblox";

/** An Open Cloud stand-in behind a stubbed global `fetch`, for universe 42 and key `test-key`. */
export interface FakeRoblox {
  maps: Record<"tokio" | "tokio-places" | "tokio-pair", Map<string, unknown>>;
  published: { topic: string; message: string }[];
  /** Requests for other hosts, which the Worker passed on with `fetch(request)`. */
  passedOn: Request[];
  /** How many Open Cloud calls came in. */
  calls: number;
  pageSize: number;
  /** When set, answers every Open Cloud call instead (or throws, like a timeout). */
  fail?: () => Response;
}

const BASE = `${OPEN_CLOUD}/42`;
const ITEM = /^\/memory-store\/sorted-maps\/([^/]+)\/items(?:\/([^/]+))?$/;

export function fakeRoblox(): FakeRoblox {
  const fake: FakeRoblox = {
    maps: {
      tokio: new Map(),
      "tokio-places": new Map(),
      "tokio-pair": new Map(),
    },
    published: [],
    passedOn: [],
    calls: 0,
    pageSize: 2,
  };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (input instanceof Request && init === undefined) {
      fake.passedOn.push(input);
      return new Response("from the origin");
    }
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.href.slice(BASE.length).split("?")[0]!;
    if (!url.href.startsWith(BASE))
      throw new Error(`unexpected fetch ${url.href}`);
    fake.calls++;
    if (fake.fail) return fake.fail();
    if (new Headers(init?.headers).get("x-api-key") !== "test-key") {
      return new Response(null, { status: 401 });
    }

    if (path === ":publishMessage" && method === "POST") {
      fake.published.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    }
    const [, mapName, itemId] = ITEM.exec(path) ?? [];
    const map = fake.maps[mapName as keyof FakeRoblox["maps"]];
    if (!map) return new Response(null, { status: 404 });

    if (itemId === undefined && method === "GET") {
      const ids = [...map.keys()];
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const end = start + fake.pageSize;
      return Response.json({
        items: ids.slice(start, end).map((id) => ({ id, value: map.get(id) })),
        nextPageToken: end < ids.length ? String(end) : "",
      });
    }
    const id = decodeURIComponent(itemId ?? "");
    if (!map.has(id)) return new Response(null, { status: 404 });
    if (method === "GET") {
      return Response.json({
        path: `${mapName}/items/${id}`,
        id,
        value: map.get(id),
        etag: "1",
      });
    }
    if (method === "DELETE") {
      map.delete(id);
      return Response.json({});
    }
    return new Response(null, { status: 405 });
  });
  return fake;
}
