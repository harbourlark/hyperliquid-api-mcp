import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";
import { buildMacd, getMacd } from "./macd.js";
import { INTERVAL_MS } from "./candle-comparison.js";

const H = 3_600_000;
function series(start: number, count: number, interval: keyof typeof INTERVAL_MS = "1h"): Candle[] {
  const step = INTERVAL_MS[interval];
  return Array.from({ length: count }, (_, i) => {
    const v = 150 + 30 * Math.sin(i / 30);
    return { s: "BTC", i: interval, t: start + i * step, T: start + (i + 1) * step - 1,
      o: String(v), h: String(v + 1), l: String(v - 1), c: String(v), v: "1", n: 1 };
  });
}

test("MACD matches an independent EMA calculation and confirms events without future candles", () => {
  const data = series(0, 400);
  const full = buildMacd(data, 0, 400 * H, "1h", { count: 400, limit: 50, includeSeries: true });
  const closes = data.map(c => Number(c.c));
  const calculate = (values: number[], period: number) => {
    const out: number[] = [];
    let value = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    out.push(value);
    for (let i = period; i < values.length; i++) {
      value = values[i]! * (2 / (period + 1)) + value * (1 - 2 / (period + 1));
      out.push(value);
    }
    return out;
  };
  const fast = calculate(closes, 12);
  const slow = calculate(closes, 26);
  const macd = slow.map((v, i) => fast[i + 14]! - v);
  const signal = calculate(macd, 9);
  assert.ok(Math.abs(full.latest.macd! - macd.at(-1)!) < 1e-8);
  assert.ok(Math.abs(full.latest.signal! - signal.at(-1)!) < 1e-8);
  assert.ok(Math.abs(full.latest.histogram! - (macd.at(-1)! - signal.at(-1)!)) < 1e-8);
  assert.ok(full.events.some(e => e.type.endsWith("signal-cross")));
  assert.ok(full.events.some(e => e.type.endsWith("zero-cross")));
  for (const e of full.events) {
    const delay = e.type.endsWith("divergence") ? 5 : 0;
    assert.equal(Date.parse(e.confirmedAt) - Date.parse(e.time), (delay + 1) * H);
  }
  const earlier = buildMacd(data, 0, 300 * H, "1h", { count: 300, limit: 50 });
  assert.deepEqual(earlier.events.map(e => e.id),
    full.events.filter(e => Date.parse(e.confirmedAt) <= 300 * H).map(e => e.id).slice(-50));
  const gap = buildMacd(data.slice(0, -1), 0, 400 * H, "1h", { count: 100 });
  assert.equal(gap.missingCandles, 1);
  assert.equal(gap.latest.macdVsSignal, "unavailable");
  const internal = buildMacd(data.filter((_, i) => i !== 389), 0, 400 * H, "1h", { count: 100 });
  assert.equal(internal.latest.macd, null);
  const bad = data.map((c, i) => i === 10 ? { ...c, c: "invalid" } : c);
  assert.throws(() => buildMacd(bad, 0, 400 * H, "1h"), /invalid price/);
});

test("MACD requests compare timeframes and report partial failures", async () => {
  const client = {
    getCandles: async (request: GetCandlesRequest) => {
      if (request.coin === "ERR") throw new Error("unavailable");
      const interval = request.interval as keyof typeof INTERVAL_MS;
      const count = Math.round((request.endTime! + 1 - request.startTime) / INTERVAL_MS[interval]);
      return series(request.startTime, count, interval);
    }
  };
  const resolve = async (coin: string) => ({ coin: coin.toUpperCase(), kind: "perpetual" });
  const result = await getMacd(client, resolve, { coins: ["BTC", "btc", "ERR"], intervals: ["1h", "4h"] }, 1000 * 4 * H);
  assert.equal(result.markets[0]!.status, "ok");
  assert.equal(result.markets[1]!.status, "duplicate");
  assert.equal(result.markets[2]!.status, "error");
  const first = result.markets[0]!;
  assert.ok("timeframes" in first && first.timeframes);
  for (const t of first.timeframes) {
    assert.ok(t.status === "ok");
    if (t.status === "ok") {
      assert.equal(t.candleCount, 180);
      assert.equal(t.warmupCandles, 87);
    }
  }
  assert.ok("comparison" in first && first.comparison);
  assert.equal(Object.values(first.comparison).flat().length, 2);
  await assert.rejects(getMacd(client, resolve, { coins: ["BTC"], fast: 30, slow: 20 }), /smaller than slow/);
  await assert.rejects(getMacd(client, resolve, { coins: ["BTC"], signal: 1 }), /signal/);
});
