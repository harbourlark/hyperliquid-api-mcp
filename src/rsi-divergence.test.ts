
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";
import { buildRsiDivergence, getRsiDivergence } from "./rsi-divergence.js";
import { INTERVAL_MS } from "./candle-comparison.js";

const H = 3_600_000;
function series(start: number, count: number, interval: keyof typeof INTERVAL_MS = "1h"): Candle[] {
  const step = INTERVAL_MS[interval];
  return Array.from({ length: count }, (_, i) => {
    const t = Math.round(start / step) + i;
    const v = 150 + 12 * Math.sin(t / 4) + 8 * Math.sin(t / 13) + 4 * Math.sin(t / 2.3);
    return {
      s: "BTC", i: interval, t: start + i * step, T: start + (i + 1) * step - 1,
      o: String(v), h: String(v + 1), l: String(v - 1), c: String(v), v: "1", n: 1
    };
  });
}

test("RSI divergence reports confirmation and excludes later candles", () => {
  const data = series(0, 356);
  const full = buildRsiDivergence(data, 0, 356 * H, "1h", { count: 356, pivot: 2, limit: 50, includeSeries: true });
  assert.ok(full.divergences.length > 0);
  for (const d of full.divergences) {
    assert.equal(Date.parse(d.confirmedAt) - Date.parse(d.time), 3 * H);
    if (d.type === "regular-bullish") assert.ok(d.price < d.previousPrice && d.rsi > d.previousRsi);
    if (d.type === "regular-bearish") assert.ok(d.price > d.previousPrice && d.rsi < d.previousRsi);
    if (d.type === "hidden-bullish") assert.ok(d.price > d.previousPrice && d.rsi < d.previousRsi);
    if (d.type === "hidden-bearish") assert.ok(d.price < d.previousPrice && d.rsi > d.previousRsi);
  }
  const end = 250 * H;
  const earlier = buildRsiDivergence(data, 0, end, "1h", { count: 250, pivot: 2, limit: 50 });
  assert.deepEqual(earlier.divergences.map(d => d.id),
    full.divergences.filter(d => Date.parse(d.confirmedAt) <= end).map(d => d.id));
  const filtered = buildRsiDivergence(data, 0, 356 * H, "1h",
    { count: 356, pivot: 2, types: ["regular-bullish"], limit: 50 });
  assert.ok(filtered.divergences.every(d => d.type === "regular-bullish"));
  assert.equal(full.series?.length, 356);

  const bad = data.map((c, i) => i === 10 ? { ...c, c: "invalid" } : c);
  assert.throws(() => buildRsiDivergence(bad, 0, 356 * H, "1h"), /invalid price/);
  const gap = buildRsiDivergence(data.filter((_, i) => i !== 340), 0, 356 * H, "1h",
    { count: 300, includeSeries: true });
  assert.equal(gap.missingCandles, 1);
});

test("RSI divergence requests cover several markets and report partial failures", async () => {
  const client = {
    getCandles: async (request: GetCandlesRequest) => {
      if (request.coin === "ERR") throw new Error("unavailable");
      const interval = request.interval as keyof typeof INTERVAL_MS;
      const count = Math.round((request.endTime! + 1 - request.startTime) / INTERVAL_MS[interval]);
      return series(0, count, interval).map((c, i) => ({ ...c, t: request.startTime + i * INTERVAL_MS[interval], T: request.startTime + (i + 1) * INTERVAL_MS[interval] - 1 }));
    }
  };
  const resolve = async (coin: string) => ({ coin: coin.toUpperCase(), kind: "perpetual" });
  const now = 1000 * 4 * H;
  const result = await getRsiDivergence(client, resolve,
    { coins: ["BTC", "btc", "ERR"], intervals: ["1h", "4h"], count: 200, pivot: 2 }, now);
  assert.equal(result.markets[0]!.status, "ok");
  assert.equal(result.markets[1]!.status, "duplicate");
  assert.equal(result.markets[2]!.status, "error");
  const first = result.markets[0]!;
  assert.ok("timeframes" in first && first.timeframes);
  for (const t of first.timeframes) {
    assert.ok(t.status === "ok");
    if (t.status === "ok") {
      assert.equal(t.candleCount, 200);
      assert.equal(t.warmupCandles, 56);
    }
  }
  assert.ok("agreement" in first && first.agreement && first.agreement.length > 0);
  await assert.rejects(getRsiDivergence(client, resolve,
    { coins: ["BTC"], intervals: ["1h", "1h"] }, now), /distinct intervals/);
  await assert.rejects(getRsiDivergence(client, resolve,
    { coins: ["BTC"], endTime: new Date(now + H).toISOString() }, now), /future/);
});
