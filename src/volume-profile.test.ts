import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";
import { buildVolumeProfile, getVolumeProfiles } from "./volume-profile.js";

const H = 3_600_000;
function candle(i: number, l: number, h: number, v: number): Candle {
  return { s: "BTC", i: "1h", t: i * H, T: (i + 1) * H - 1,
    o: String(l), c: String(h), l: String(l), h: String(h), v: String(v), n: 1 };
}
function near(a: number, b: number) {
  assert.ok(Math.abs(a - b) < 1e-8, String(a) + " != " + String(b));
}

test("volume profile distributes candle volume and expands a contiguous value area", () => {
  const p = buildVolumeProfile([
    candle(0, 100, 150, 50),
    candle(1, 120, 130, 100),
    candle(2, 150, 150, 10),
    candle(1, 120, 130, 100),
    candle(3, 10, 200, 999)
  ], 0, 3 * H, 3, 5, 70);
  assert.equal(p.status, "ok");
  if (p.status !== "ok") return;
  assert.equal(p.candleCount, 3);
  near(p.totalVolume, 160);
  near(p.bins.reduce((s, b) => s + b.volume, 0), 160);
  near(p.bins.reduce((s, b) => s + b.sharePct, 0), 100);
  assert.equal(p.pointOfControl.from, 120);
  assert.equal(p.pointOfControl.to, 130);
  near(p.pointOfControl.volume, 110);
  assert.equal(p.bins[1]!.inValueArea, true);
  near(p.bins[4]!.volume, 20);
  near(p.valueArea.actualPct, 120 / 160 * 100);
  assert.equal(p.lastClosePosition, "above value area");
  near(p.approximateQuoteVolume, 50 * 125 + 100 * 125 + 10 * 150);
});

test("volume profile handles flat prices, missing candles and zero volume", () => {
  const flat = buildVolumeProfile([candle(0, 42, 42, 3)], 0, 2 * H, 2, 20, 70);
  assert.equal(flat.status, "ok");
  if (flat.status === "ok") {
    assert.equal(flat.bins.length, 1);
    assert.equal(flat.valueArea.actualPct, 100);
    assert.equal(flat.missingCandles, 1);
  }
  assert.equal(buildVolumeProfile([], 0, H, 1).status, "no closed candles");
  assert.equal(buildVolumeProfile([candle(0, 1, 2, 0)], 0, H, 1).status, "no volume");
  assert.throws(() => buildVolumeProfile([candle(0, 3, 2, 1)], 0, H, 1), /invalid/);
});

test("volume profiles use historical closed windows and isolate market errors", async () => {
  const calls: GetCandlesRequest[] = [];
  const client = {
    async getCandles(params: GetCandlesRequest) {
      calls.push(params);
      if (params.coin === "ERR") throw new Error("unavailable");
      return [candle(9, 100, 101, 2), candle(10, 101, 102, 3), candle(11, 1, 2, 100)];
    }
  };
  const resolve = async (coin: string) => {
    if (coin === "BAD") throw new Error("unknown market");
    return { coin: coin === "btc" ? "BTC" : coin, kind: "perpetual" };
  };
  const r = await getVolumeProfiles(client, resolve, {
    coins: ["BTC", "btc", "ERR", "BAD"], hours: 2, endTime: new Date(11 * H + 1000).toISOString()
  }, 20 * H);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { coin: "BTC", interval: "1h", startTime: 9 * H, endTime: 11 * H - 1 });
  assert.deepEqual(r.markets.map(m => m.status), ["ok", "duplicate", "error", "error"]);
  await assert.rejects(getVolumeProfiles(client, resolve, {
    coins: ["BTC"], endTime: new Date(30 * H).toISOString()
  }, 20 * H), /future/);
  await assert.rejects(getVolumeProfiles(client, resolve, {
    coins: ["BTC"], interval: "5m", hours: 1000
  }, 20 * H), /maximum 1000/);
});
