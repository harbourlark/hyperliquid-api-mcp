import type { Candle as HyperliquidCandle, RestClient } from "@siebly/hyperliquid-api";
import { comparisonWindow, INTERVAL_MS, type ComparisonInterval, type ComparisonMarket } from "./candle-comparison.js";

type Interval = ComparisonInterval;
const iso = (time: number): string => new Date(time).toISOString();

interface Candle {
  timestamp: number;
  interval: Interval;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface PriceBar { time: number; low: number; high: number; close: number; }

interface CrossoverOptions {
  fast: number;
  slow: number;
  average: "sma" | "ema";
}
interface Bar {
  time: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  fast: number | null;
  slow: number | null;
  differencePercent: number | null;
}
interface Crossover {
  id: string;
  type: "golden-cross" | "death-cross";
  time: string;
  confirmedAt: string;
  close: number;
  fast: number;
  slow: number;
  volumeRatio: number | null;
  reversedAt: string | null;
  barsUntilReversal: number | null;
}

function movingAverage(
  closes: number[],
  period: number,
  kind: "sma" | "ema",
): (number | null)[] {
  const result: (number | null)[] = [];
  let sum = 0;
  let ema = 0;
  const alpha = 2 / (period + 1);
  for (let i = 0; i < closes.length; i++) {
    const close = closes[i]!;
    sum += close;
    if (i >= period) sum -= closes[i - period]!;
    if (i < period - 1) {
      result.push(null);
    } else if (kind === "sma") {
      result.push(sum / period);
    } else {
      ema = i === period - 1 ? sum / period : ema + alpha * (close - ema);
      result.push(ema);
    }
  }
  return result;
}

export function detectCrossovers(candles: Candle[], o: CrossoverOptions) {
  const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
  const segments: Candle[][] = [];
  for (const c of sorted) {
    const segment = segments.at(-1);
    const last = segment?.at(-1);
    if (!segment || !last) {
      segments.push([c]);
    } else if (c.timestamp === last.timestamp) {
      throw new Error("Duplicate candle at " + iso(c.timestamp));
    } else if (c.timestamp - last.timestamp !== INTERVAL_MS[last.interval]) {
      segments.push([c]);
    } else {
      segment.push(c);
    }
  }
  const bars: Bar[] = [];
  const crossovers: Crossover[] = [];
  for (const segment of segments) {
    const closes = segment.map((c) => c.close);
    const fast = movingAverage(closes, o.fast, o.average);
    const slow = movingAverage(closes, o.slow, o.average);
    let direction = 0;
    let previous: { event: Crossover; index: number } | undefined;
    for (let i = 0; i < segment.length; i++) {
      const c = segment[i]!;
      const f = fast[i] ?? null;
      const s = slow[i] ?? null;
      bars.push({
        time: iso(c.timestamp),
        timestamp: c.timestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        fast: f,
        slow: s,
        differencePercent:
          f !== null && s !== null && s !== 0 ? ((f - s) / s) * 100 : null,
      });
      if (f === null || s === null) continue;
      const difference = f - s;
      // Ignore floating-point noise when both averages are mathematically equal.
      const scale = Math.max(Math.abs(f), Math.abs(s), 1e-300);
      const sign =
        Math.abs(difference) <= scale * 1e-12 ? 0 : Math.sign(difference);
      if (sign === 0) continue;
      if (direction !== 0 && sign !== direction) {
        const type = sign > 0 ? "golden-cross" : "death-cross";
        const confirmedAt = iso(c.timestamp + INTERVAL_MS[c.interval]);
        let volumeRatio: number | null = null;
        if (i >= 20) {
          const mean =
            segment.slice(i - 20, i).reduce((sum, x) => sum + x.volume, 0) / 20;
          if (mean > 0) volumeRatio = c.volume / mean;
        }
        if (previous) {
          previous.event.reversedAt = confirmedAt;
          previous.event.barsUntilReversal = i - previous.index;
        }
        const event: Crossover = {
          id: type + ":" + c.timestamp,
          type,
          time: iso(c.timestamp),
          confirmedAt,
          close: c.close,
          fast: f,
          slow: s,
          volumeRatio,
          reversedAt: null,
          barsUntilReversal: null,
        };
        crossovers.push(event);
        previous = { event, index: i };
      }
      direction = sign;
    }
  }
  const last = bars.at(-1);
  const finalSegment = segments.at(-1) ?? [];
  const state: "above" | "below" | "equal" | "unavailable" =
    !last || last.fast === null || last.slow === null
      ? "unavailable"
      : last.fast > last.slow
        ? "above"
        : last.fast < last.slow
          ? "below"
          : "equal";
  let stateBars = 0;
  if (state !== "unavailable") {
    for (let i = bars.length - 1; i >= bars.length - finalSegment.length; i--) {
      const b = bars[i]!;
      if (b.fast === null || b.slow === null) break;
      const current =
        b.fast > b.slow ? "above" : b.fast < b.slow ? "below" : "equal";
      if (current !== state) break;
      stateBars++;
    }
  }
  return {
    bars,
    crossovers,
    state,
    stateBars,
    segments: segments.length,
  };
}


export interface GoldenCrossQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  fast?: number;
  slow?: number;
  average?: "sma" | "ema";
  endTime?: string;
  limit?: number;
  includeSeries?: boolean;
}

export function buildGoldenCross(input: HyperliquidCandle[], startTime: number, endTime: number,
  interval: ComparisonInterval, query: Omit<GoldenCrossQuery, "coins"> = {}) {
  const step = INTERVAL_MS[interval];
  const unique = new Map<number, PriceBar>();
  for (const c of input) {
    if (c.t < startTime || c.t >= endTime || c.T >= endTime) continue;
    const bar = { time: c.t, low: Number(c.l), high: Number(c.h), close: Number(c.c) };
    const open = Number(c.o);
    if ([c.o, c.h, c.l, c.c].some(v => v.trim() === "") ||
        ![bar.time, bar.low, bar.high, bar.close, open].every(Number.isFinite) ||
        bar.low <= 0 || bar.high < bar.low || bar.close < bar.low || bar.close > bar.high ||
        open < bar.low || open > bar.high || bar.time % step !== 0) {
      throw new Error("Hyperliquid returned a candle with invalid price or time data.");
    }
    unique.set(c.t, bar);
  }
  const originalByTime = new Map(input.map(c => [c.t, c]));
  const candles: Candle[] = [...unique.values()].sort((a, b) => a.time - b.time).map(b => {
    const original = originalByTime.get(b.time)!;
    return {
      timestamp: b.time, interval, open: Number(original.o), high: b.high, low: b.low,
      close: b.close, volume: Number.isFinite(Number(original.v)) ? Number(original.v) : 0
    };
  });
  const count = query.count ?? 365;
  const fast = query.fast ?? 50;
  const slow = query.slow ?? 200;
  const average = query.average ?? "sma";
  if (fast >= slow) throw new Error("fast must be smaller than slow.");
  const requestedStart = endTime - count * step;
  if (candles.length < slow + 1) throw new Error("Not enough closed candles for the slow moving average.");
  const a = detectCrossovers(candles, { fast, slow, average });
  const found = a.crossovers.filter(d => Date.parse(d.time) >= requestedStart);
  const limit = query.limit ?? 10;
  const latest = a.bars.at(-1)!;
  const selected = candles.filter(c => c.timestamp >= requestedStart).length;
  const stale = latest.timestamp !== endTime - step;
  return {
    status: "ok" as const,
    interval,
    startTime: iso(requestedStart),
    endTime: iso(endTime),
    candleCount: selected,
    missingCandles: Math.max(0, count - selected),
    warmupCandles: candles.length - selected,
    latest: {
      time: latest.time, close: latest.close, fast: latest.fast, slow: latest.slow,
      differencePercent: latest.differencePercent,
      fastIs: stale ? "unavailable" as const : a.state,
      consecutiveCandles: stale ? 0 : a.stateBars
    },
    totalCrossovers: found.length,
    crossovers: found.slice(-limit).reverse(),
    ...(query.includeSeries ? {
      series: a.bars.filter(b => b.timestamp >= requestedStart).map(b => ({
        time: b.time, close: b.close, fast: b.fast, slow: b.slow
      }))
    } : {})
  };
}
type Result = ReturnType<typeof buildGoldenCross>;

export async function getGoldenCross(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: GoldenCrossQuery,
  now = Date.now()
) {
  const count = query.count ?? 365;
  const fast = query.fast ?? 50;
  const slow = query.slow ?? 200;
  const average = query.average ?? "sma";
  const limit = query.limit ?? 10;
  const intervals = query.intervals ?? ["1h", "4h", "1d"];
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  };
  if (!query.coins.length || query.coins.length > 5) throw new Error("Specify between 1 and 5 markets.");
  if (!intervals.length || intervals.length > 5 || new Set(intervals).size !== intervals.length ||
      intervals.some(i => !Object.hasOwn(INTERVAL_MS, i)))
    throw new Error("Specify between 1 and 5 distinct intervals from 5m, 15m, 1h, 4h and 1d.");
  check("count", count, 10, 500);
  check("fast", fast, 2, 499);
  check("slow", slow, 3, 500);
  check("limit", limit, 1, 50);
  if (fast >= slow) throw new Error("fast must be smaller than slow.");
  if (average !== "sma" && average !== "ema") throw new Error("average must be sma or ema.");
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");
  const warmup = slow;
  const seen = new Set<string>();
  const markets = await Promise.all(query.coins.map(async input => {
    try {
      const market = await resolve(input);
      if (seen.has(market.coin)) return { requestedCoin: input, coin: market.coin, status: "duplicate" as const };
      seen.add(market.coin);
      const timeframes = await Promise.all(intervals.map(async interval => {
        try {
          const window = comparisonWindow(interval, (count + warmup) * INTERVAL_MS[interval] / 3_600_000, requestedEnd);
          const candles = await client.getCandles({
            coin: market.coin, interval, startTime: window.startTime, endTime: window.endTime - 1
          });
          if (!Array.isArray(candles)) throw new Error("Hyperliquid returned an invalid candle response.");
          return buildGoldenCross(candles, window.startTime, window.endTime, interval, query);
        } catch (error) {
          return { interval, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      const successful = timeframes.filter((t): t is Result => t.status === "ok");
      const comparison = {
        above: successful.filter(t => t.latest.fastIs === "above").map(t => t.interval),
        below: successful.filter(t => t.latest.fastIs === "below").map(t => t.interval),
        equal: successful.filter(t => t.latest.fastIs === "equal").map(t => t.interval),
        unavailable: successful.filter(t => t.latest.fastIs === "unavailable").map(t => t.interval)
      };
      return {
        requestedCoin: input, coin: market.coin, market: market.kind,
        status: successful.length === 0 ? "error" as const :
          successful.length === timeframes.length ? "ok" as const : "partial" as const,
        timeframes,
        comparison
      };
    } catch (error) {
      return { requestedCoin: input, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return {
    fast, slow, average,
    markets,
    notes: "Calculated from closed candles. A golden cross occurs when the fast moving average crosses above the slow moving average; a death cross is the opposite. Crossovers are listed newest first. Both averages restart after a missing candle."
  };
}
