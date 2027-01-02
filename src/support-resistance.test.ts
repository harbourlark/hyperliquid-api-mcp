import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";
import { buildSupportResistance, getSupportResistance } from "./support-resistance.js";
import { INTERVAL_MS } from "./candle-comparison.js";

const H = 3_600_000;
function bars(values: number[], start = 0, interval: keyof typeof INTERVAL_MS = "1h"): Candle[] {
  const step = INTERVAL_MS[interval];
  return values.map((v, i) => ({ s: "BTC", i: interval, t: start + i * step, T: start + (i + 1) * step - 1,
    o: String(v), h: String(v), l: String(v), c: String(v), v: "1", n: 1 }));
}
const wave = (n: number) => Array.from({ length: n }, (_, i) => 150 + 30 * Math.sin(i / 5));

test("support and resistance groups confirmed swings and calculates classic pivots", () => {
  const values = [100, 105, 110, 105, 100, 95, 100, 105, 110.5, 105, 100, 95, 100, 105, 115, 110.5, 116];
  const data = bars(values);
  const r = buildSupportResistance(data, 0, data.length * H, "1h", { count: data.length, pivot: 1, limit: 50 });
  assert.ok(r.zones.some(z => z.low === 110 && z.high === 110.5 && z.touches === 3));
  assert.ok(r.events.some(e => e.type === "breakout"));
  assert.ok(r.events.some(e => e.type === "breakdown"));
  const p = r.classicPivots!;
  assert.equal(p.pivot, 116);
  const wide = bars(Array.from({ length: 10 }, () => 100));
  wide[9] = { ...wide[9]!, h: "130", l: "90", c: "120" };
  const flat = buildSupportResistance(wide, 0, 10 * H, "1h", { count: 10 });
  assert.equal(flat.totalZones, 0);
  assert.ok(Math.abs(flat.classicPivots!.pivot - (340 / 3)) < 1e-10);
  assert.ok(Math.abs(flat.classicPivots!.resistance1 - (2 * 340 / 3 - 90)) < 1e-10);
  const early = buildSupportResistance(data, 0, 3 * H, "1h", { count: 3, pivot: 1 });
  assert.equal(early.totalZones, 0);
  const full = buildSupportResistance(bars(wave(100)), 0, 100 * H, "1h", { count: 100, limit: 50 });
  const prefix = buildSupportResistance(bars(wave(60)), 0, 60 * H, "1h", { count: 60, limit: 50 });
  assert.deepEqual(prefix.events, full.events.filter(e => Date.parse(e.time) <= 60 * H).slice(0, 50));
  const stale = buildSupportResistance(bars(wave(30)).slice(0, -1), 0, 30 * H, "1h", { count: 30 });
  assert.equal(stale.stale, true);
  assert.equal(stale.nearestSupport, null);
  assert.equal(stale.classicPivots, null);
  const bad = bars(wave(30));
  bad[3] = { ...bad[3]!, c: "invalid" };
  assert.throws(() => buildSupportResistance(bad, 0, 30 * H, "1h"), /invalid price/);
});

test("support and resistance compares timeframes and reports partial failures", async () => {
  const client = {
    getCandles: async (request: GetCandlesRequest) => {
      if (request.coin === "ERR") throw new Error("unavailable");
      const interval = request.interval as keyof typeof INTERVAL_MS;
      const count = Math.round((request.endTime! + 1 - request.startTime) / INTERVAL_MS[interval]);
      return bars(wave(count), request.startTime, interval);
    }
  };
  const resolve = async (coin: string) => ({ coin: coin.toUpperCase(), kind: "perpetual" });
  const r = await getSupportResistance(client, resolve, { coins: ["BTC", "btc", "ERR"], intervals: ["1h", "4h"] }, 1000 * 4 * H);
  assert.deepEqual(r.markets.map(m => m.status), ["ok", "duplicate", "error"]);
  const first = r.markets[0]!;
  assert.ok("comparison" in first && first.comparison);
  assert.equal(first.comparison.length, 2);
  await assert.rejects(getSupportResistance(client, resolve, { coins: ["BTC"], tolerance: 11 }), /tolerance/);
  await assert.rejects(getSupportResistance(client, resolve, { coins: ["BTC"], count: 10, pivot: 5 }), /twice pivot/);
});
