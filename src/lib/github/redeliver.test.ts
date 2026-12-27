import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listAppDeliveries, MAX_DELIVERY_PAGES, redeliverAppDelivery, type AppDelivery } from "./app";
import { MAX_DELIVERY_ATTEMPTS, REDELIVER_LIMIT, REDELIVER_WINDOW_MS, redeliverFailed, type DeliveryApi } from "./redeliver";

const NOW = new Date("2026-12-27T10:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const attempt = (guid: string, statusCode: number, minutes: number, id = `${guid.length}${minutes}`): AppDelivery => ({ id, guid, statusCode, deliveredAt: ago(minutes) });

function api(deliveries: AppDelivery[], fail: string[] = []) {
  const sent: string[] = [];
  const impl: DeliveryApi = {
    async list(since) {
      expect(since).toEqual(new Date(NOW.getTime() - REDELIVER_WINDOW_MS));
      return { deliveries, complete: true };
    },
    async redeliver(id) {
      if (fail.includes(id)) throw new Error("GitHub POST failed: 500");
      sent.push(id);
    },
  };
  return { impl, sent };
}

describe("redeliverFailed (T-023)", () => {
  it("AC-001: resends a failed delivery by its latest attempt, and one GitHub got no answer to", async () => {
    const { impl, sent } = api([attempt("a", 500, 10, "2"), attempt("a", 500, 60, "1"), attempt("b", 0, 30, "3")]);
    const r = await redeliverFailed(impl, NOW);
    expect(sent).toEqual(["3", "2"]); // oldest first
    expect(r).toMatchObject({ failed: 2, redelivered: ["b", "a"], exhausted: [], errors: [] });
  });

  it("AC-002: a delivery with any successful attempt is settled, whatever the order", async () => {
    const { impl, sent } = api([attempt("a", 500, 10), attempt("a", 200, 20), attempt("b", 200, 5), attempt("b", 500, 50)]);
    expect(await redeliverFailed(impl, NOW)).toMatchObject({ failed: 0, redelivered: [] });
    expect(sent).toEqual([]);
  });

  it("AC-003: waits longer after each attempt, and stops at the attempt limit", async () => {
    const fresh = api([attempt("a", 500, 1)]);
    expect((await redeliverFailed(fresh.impl, NOW)).redelivered).toEqual([]);
    const second = api([attempt("a", 500, 3, "2"), attempt("a", 500, 60, "1")]); // two attempts: wait 4 minutes
    expect((await redeliverFailed(second.impl, NOW)).redelivered).toEqual([]);
    const spent = api(Array.from({ length: MAX_DELIVERY_ATTEMPTS }, (_, i) => attempt("a", 500, 100 + i, String(i))));
    expect(await redeliverFailed(spent.impl, NOW)).toMatchObject({ redelivered: [], exhausted: ["a"] });
  });

  it("AC-004: one refused redelivery doesn't stop the others, and a run is limited", async () => {
    const { impl, sent } = api([attempt("a", 500, 90, "1"), attempt("b", 500, 80, "2")], ["1"]);
    const r = await redeliverFailed(impl, NOW);
    expect(sent).toEqual(["2"]);
    expect(r.errors).toEqual([{ guid: "a", error: "GitHub POST failed: 500" }]);
    const many = api(Array.from({ length: REDELIVER_LIMIT + 5 }, (_, i) => attempt(`g${i}`, 500, 100 + i, String(i))));
    expect((await redeliverFailed(many.impl, NOW)).redelivered).toHaveLength(REDELIVER_LIMIT);
  });
});

it("AC-007: stops asking once its time is up, and says it isn't complete", async () => {
  const controller = new AbortController();
  const { impl, sent } = api([attempt("a", 500, 90, "1"), attempt("b", 500, 80, "2")]);
  const redeliver = impl.redeliver;
  impl.redeliver = async (id) => { await redeliver(id); controller.abort(); };
  expect(await redeliverFailed(impl, NOW, controller.signal)).toMatchObject({ redelivered: ["a"], errors: [], complete: false });
  expect(sent).toEqual(["1"]);
});

describe("the App's delivery API (T-023)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const config = { appId: "1", privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const row = (id: string, minutes: number) => `{"id": ${id}, "guid": "g-${id}", "delivered_at": "${ago(minutes).toISOString()}", "status_code": 500}`;

  it("AC-005: keeps every digit of a large id, follows the cursor and stops at the window", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return urls.length === 1
        ? new Response(`[${row("9007199254740993", 5)}]`, { headers: { link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_abc>; rel="next"' } })
        : new Response(`[${row("12", 20)},${row("11", 90)}]`);
    });
    const r = await listAppDeliveries(config, ago(60));
    expect(r.deliveries.map((d) => d.id)).toEqual(["9007199254740993", "12"]);
    expect(r.complete).toBe(true);
    expect(urls[1]).toBe("https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_abc");
  });

  it("AC-005: says so when there are more pages than it reads", async () => {
    vi.stubGlobal("fetch", async () => new Response(`[${row("1", 5)}]`, { headers: { link: '<https://api.github.com/app/hook/deliveries?cursor=more>; rel="next"' } }));
    const r = await listAppDeliveries(config, ago(60));
    expect(r.complete).toBe(false);
    expect(r.deliveries).toHaveLength(MAX_DELIVERY_PAGES);
  });

  it("AC-001: accepts GitHub's 202 with an empty body, and refuses an id that isn't a number", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    await redeliverAppDelivery(config, "42");
    expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/app/hook/deliveries/42/attempts", expect.objectContaining({ method: "POST" }));
    await expect(redeliverAppDelivery(config, "42/../../x")).rejects.toThrow(/invalid delivery id/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
