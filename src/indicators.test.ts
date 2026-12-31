import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "@siebly/hyperliquid-api";
import { calculateIndicators, getTechnicalIndicators } from "./indicators.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 31, 12);

function candles(count: number, price: (i: number) => number): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const p = price(i);
    const t = NOW - (count - i) * HOUR;
    return { t, T: t + HOUR - 1, s: "BTC", i: "1h", o: String(p), c: String(p), h: String(p + 1), l: String(p - 1), v: "10", n: 1 };
  });
}

test("linear rising prices produce the expected moving averages, RSI and ATR", () => {
  const data = candles(300, i => 100 + i);
  const result = calculateIndicators(data, "1h", NOW, 3);
  const l = result.latest;
  assert.equal(l.close, 399);
  assert.equal(l.sma20, 389.5);
  assert.equal(l.sma200, 299.5);
  assert.equal(l.rsi14, 100);
  assert.equal(l.atr14, 2);
  // EMA of a linear series lags by (period - 1) / 2 once warmed up.
  assert.ok(Math.abs(l.ema12! - (399 - 5.5)) < 1e-6);
  assert.ok(Math.abs(l.macd.line! - 7) < 1e-5);
  assert.equal(l.relativeVolume20, 1);
  assert.equal(result.history?.length, 3);
  assert.equal(result.history?.[2]?.close, 398);
  assert.equal(result.stale, false);
});

test("flat, falling and short series", () => {
  const flat = calculateIndicators(candles(60, () => 100), "1h", NOW).latest;
  assert.equal(flat.rsi14, 50);
  assert.equal(flat.bollinger20.upper, 100);
  assert.equal(flat.bollinger20.percentB, null);
  assert.equal(flat.sma200, null);
  assert.equal(calculateIndicators(candles(60, i => 200 - i), "1h", NOW).latest.rsi14, 0);
  const short = calculateIndicators(candles(3, i => 100 + i), "1h", NOW).latest;
  assert.equal(short.rsi14, null);
  assert.equal(short.macd.signal, null);
});

test("unfinished candles and duplicates are excluded, and gaps restart indicators", () => {
  const data = candles(100, i => 100 + i);
  const open = { ...data[99]!, t: NOW, T: NOW + HOUR - 1, c: "10000", h: "10000" };
  const result = calculateIndicators([...data, data[99]!, open].reverse(), "1h", NOW);
  assert.equal(result.candleCount, 100);
  assert.equal(result.latest.close, 199);
  const gap = calculateIndicators(data.filter((_, i) => i !== 89), "1h", NOW);
  assert.equal(gap.missingCandles, 1);
  assert.equal(gap.candleCount, 10);
  assert.equal(gap.latest.rsi14, null);
  assert.equal(calculateIndicators(data.slice(0, 99), "1h", NOW).stale, true);
  assert.throws(() => calculateIndicators([], "1h", NOW), /No closed candles/);
});

test("multiple intervals retain successful results when another market fails", async () => {
  const client = {
    getCandles: async (request: { coin: string }) => {
      if (request.coin === "BAD") throw new Error("unavailable");
      return candles(250, i => 100 + Math.sin(i));
    }
  };
  const resolve = async (coin: string) => {
    if (coin === "UNKNOWN") throw new Error("unknown market");
    return { coin: coin === "btc" ? "BTC" : coin, kind: "perp" };
  };
  const result = await getTechnicalIndicators(client, ["BTC", "btc", "BAD", "UNKNOWN"], resolve, ["1h", "1h"], 0, NOW);
  assert.equal(result.results.length, 1);
  assert.equal(result.errors.length, 2);
  await assert.rejects(
    getTechnicalIndicators(client, ["A", "B", "C", "D"], resolve, ["5m", "15m", "1h", "4h"], 0, NOW),
    /at most 15/
  );
});
