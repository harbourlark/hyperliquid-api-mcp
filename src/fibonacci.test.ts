import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";
import { buildFibonacci, getFibonacci } from "./fibonacci.js";

const H = 3_600_000;
function candle(i: number, l: number, h: number, c = (l + h) / 2, interval: Candle["i"] = "1h", step = H): Candle {
  return { s: "BTC", i: interval, t: i * step, T: (i + 1) * step - 1,
    o: String(c), c: String(c), l: String(l), h: String(h), v: "1", n: 1 };
}
function near(a: number, b: number) {
  assert.ok(Math.abs(a - b) < 1e-8, String(a) + " != " + String(b));
}
const iso = (i: number) => new Date(i * H).toISOString();

test("manual upward and downward Fibonacci levels", () => {
  const up = buildFibonacci([candle(0, 100, 110), candle(1, 180, 200), candle(2, 130, 160)], 0, 3 * H, "1h",
    { from: iso(0), to: iso(1), direction: "up" });
  near(up.retracements.find(l => l.ratio === 0.5)!.price, 150);
  near(up.retracements.find(l => l.ratio === 0.618)!.price, 138.2);
  near(up.extensions.find(l => l.ratio === 1.618)!.price, 261.8);
  assert.equal(up.retracements.find(l => l.ratio === 0.5)!.touches, 1);
  assert.equal(up.zone50To618.containsLatest, true);

  const down = buildFibonacci([candle(0, 190, 200), candle(1, 100, 110), candle(2, 240, 250)], 0, 3 * H, "1h",
    { from: iso(0), to: iso(1), direction: "down" });
  near(down.retracements.find(l => l.ratio === 0.618)!.price, 161.8);
  assert.equal(down.invalidated, true);
  assert.ok(down.extensions.every(l => l.price > 0));
});

test("automatic pivots ignore open candles and extend to later extremes", () => {
  const values = [150, 120, 100, 120, 150, 200, 180, 160, 170];
  const bars = values.map((v, i) => candle(i, v - 1, v + 1));
  const p = buildFibonacci([...bars, candle(9, 300, 400)], 0, 9 * H, "1h", { pivot: 2 });
  assert.equal(p.method, "pivots");
  assert.equal(p.direction, "up");
  assert.equal(p.swing.start.price, 99);
  assert.equal(p.swing.end.price, 201);
  assert.equal(p.swing.confirmedAt, iso(8));

  const extended = buildFibonacci([...bars, candle(9, 209, 221)], 0, 10 * H, "1h", { pivot: 2, direction: "up" });
  assert.equal(extended.swing.end.price, 221);
  assert.equal(extended.swing.confirmedAt, null);

  const gaps = buildFibonacci(bars.filter((_, i) => i !== 4), 0, 9 * H, "1h", { pivot: 2, direction: "up" });
  assert.equal(gaps.missingCandles, 1);
  assert.throws(() => buildFibonacci([candle(0, 100, 110)], 0, H, "1h"), /two closed candles/);
});

test("multi-market requests report partial errors and group matching timeframes", async () => {
  const requests: GetCandlesRequest[] = [];
  const client = {
    getCandles: async (request: GetCandlesRequest) => {
      requests.push(request);
      if (request.coin === "ERR") throw new Error("unavailable");
      const step = request.interval === "4h" ? 4 * H : H;
      const start = request.startTime / step;
      return Array.from({ length: 10 }, (_, i) => {
        const p = 100 + i * 10;
        return candle(start + i, p, p + 2, p + 1, request.interval, step);
      });
    }
  };
  const resolve = async (coin: string) => ({ coin, kind: "perpetual" });
  const now = 100 * 4 * H;
  const result = await getFibonacci(client, resolve, { coins: ["BTC", "ERR"], intervals: ["1h", "4h"], count: 10 }, now);
  assert.equal(result.markets[0]!.status, "ok");
  assert.equal(result.markets[1]!.status, "error");
  const first = result.markets[0]!;
  assert.ok("confluence" in first && first.confluence.length > 0);
  assert.equal(requests.length, 4);
  await assert.rejects(getFibonacci(client, resolve, {
    coins: ["BTC"], from: iso(0), to: iso(1)
  }, now), /exactly one/);
  await assert.rejects(getFibonacci(client, resolve, {
    coins: ["BTC"], endTime: new Date(now + H).toISOString()
  }, now), /future/);
});
