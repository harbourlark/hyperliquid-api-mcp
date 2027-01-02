import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";
import { buildGoldenCross, getGoldenCross } from "./golden-cross.js";
import { INTERVAL_MS } from "./candle-comparison.js";

const H = 3_600_000;
function series(start: number, count: number, interval: keyof typeof INTERVAL_MS = "1h"): Candle[] {
  const step = INTERVAL_MS[interval];
  return Array.from({ length: count }, (_, i) => {
    const v = 150 + 30 * Math.sin(i / 30);
    return {
      s: "BTC", i: interval, t: start + i * step, T: start + (i + 1) * step - 1,
      o: String(v), h: String(v + 1), l: String(v - 1), c: String(v), v: "1", n: 1
    };
  });
}

test("golden cross calculation uses closed candles and handles gaps", () => {
  const data = series(0, 600);
  for (const average of ["sma", "ema"] as const) {
    const full = buildGoldenCross(data, 0, 600 * H, "1h",
      { count: 600, fast: 5, slow: 20, average, limit: 50, includeSeries: true });
    assert.ok(full.crossovers.some(c => c.type === "golden-cross"));
    assert.ok(full.crossovers.some(c => c.type === "death-cross"));
    for (const c of full.crossovers) assert.equal(Date.parse(c.confirmedAt) - Date.parse(c.time), H);
    const earlier = buildGoldenCross(data, 0, 400 * H, "1h",
      { count: 400, fast: 5, slow: 20, average, limit: 50 });
    assert.deepEqual(earlier.crossovers.map(c => c.id),
      full.crossovers.filter(c => Date.parse(c.confirmedAt) <= 400 * H).map(c => c.id));
    assert.equal(full.series?.length, 600);
    if (average === "sma") {
      const expected = data.slice(-20).reduce((sum, c) => sum + Number(c.c), 0) / 20;
      assert.ok(Math.abs(full.latest.slow! - expected) < 1e-8);
    }
  }
  const gap = buildGoldenCross(data.slice(0, -1), 0, 600 * H, "1h", { count: 300 });
  assert.equal(gap.missingCandles, 1);
  assert.equal(gap.latest.fastIs, "unavailable");
  const bad = data.map((c, i) => i === 10 ? { ...c, c: "invalid" } : c);
  assert.throws(() => buildGoldenCross(bad, 0, 600 * H, "1h"), /invalid price/);
});

test("golden cross requests compare timeframes and report partial failures", async () => {
  const client = {
    getCandles: async (request: GetCandlesRequest) => {
      if (request.coin === "ERR") throw new Error("unavailable");
      const interval = request.interval as keyof typeof INTERVAL_MS;
      const count = Math.round((request.endTime! + 1 - request.startTime) / INTERVAL_MS[interval]);
      return series(request.startTime, count, interval);
    }
  };
  const resolve = async (coin: string) => ({ coin: coin.toUpperCase(), kind: "perpetual" });
  const result = await getGoldenCross(client, resolve,
    { coins: ["BTC", "btc", "ERR"], intervals: ["1h", "4h"] }, 1000 * 4 * H);
  assert.equal(result.markets[0]!.status, "ok");
  assert.equal(result.markets[1]!.status, "duplicate");
  assert.equal(result.markets[2]!.status, "error");
  const first = result.markets[0]!;
  assert.ok("timeframes" in first && first.timeframes);
  for (const t of first.timeframes) {
    assert.ok(t.status === "ok");
    if (t.status === "ok") {
      assert.equal(t.candleCount, 365);
      assert.equal(t.warmupCandles, 200);
    }
  }
  assert.ok("comparison" in first && first.comparison);
  assert.equal(Object.values(first.comparison).flat().length, 2);
  await assert.rejects(getGoldenCross(client, resolve, { coins: ["BTC"], fast: 200, slow: 50 }), /smaller than slow/);
  await assert.rejects(getGoldenCross(client, resolve, { coins: ["BTC"], intervals: ["1h", "1h"] }), /distinct intervals/);
});
