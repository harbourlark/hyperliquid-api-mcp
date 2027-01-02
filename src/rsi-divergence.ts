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

const TYPES = [
  "regular-bullish",
  "regular-bearish",
  "hidden-bullish",
  "hidden-bearish",
] as const;
type DivergenceType = (typeof TYPES)[number];

interface Pivot {
  index: number;
  kind: "low" | "high";
  time: string;
  confirmedAt: string;
  confirmedIndex: number;
  price: number;
  rsi: number;
}

interface Divergence {
  id: string;
  type: DivergenceType;
  previousTime: string;
  time: string;
  confirmedAt: string;
  previousPrice: number;
  price: number;
  previousRsi: number;
  rsi: number;
  priceChangePercent: number;
  rsiChange: number;
  barsBetween: number;
  invalidatedAt: string | null;
}

interface Bar {
  time: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  rsi: number | null;
}

interface PivotOptions {
  period: number;
  left: number;
  right: number;
  minGap: number;
  maxGap: number;
  minChange: number;
  source: "close" | "high-low";
  types: readonly DivergenceType[];
}

function rsiValue(gain: number, loss: number): number {
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

function analyseSegment(candles: Candle[], o: PivotOptions) {
  const interval = candles[0]?.interval ?? "1h";
  const step = INTERVAL_MS[interval];
  const values: (number | null)[] = candles.map(() => null);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < candles.length; i++) {
    const change = candles[i]!.close - candles[i - 1]!.close;
    const up = Math.max(change, 0);
    const down = Math.max(-change, 0);
    if (i <= o.period) {
      gain += up / o.period;
      loss += down / o.period;
    } else {
      gain = (gain * (o.period - 1) + up) / o.period;
      loss = (loss * (o.period - 1) + down) / o.period;
    }
    if (i >= o.period) values[i] = rsiValue(gain, loss);
  }

  const bars: Bar[] = candles.map((c, i) => ({
    time: iso(c.timestamp),
    timestamp: c.timestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
    rsi: values[i] ?? null,
  }));
  const pivots: Pivot[] = [];
  const divergences: Divergence[] = [];

  for (const kind of ["low", "high"] as const) {
    const price = (i: number): number => {
      const c = candles[i]!;
      if (o.source === "close") return c.close;
      return kind === "low" ? c.low : c.high;
    };
    let previous: Pivot | undefined;
    for (let i = o.left; i + o.right < candles.length; i++) {
      const rsi = values[i];
      if (rsi === null || rsi === undefined) continue;
      let isPivot = true;
      for (let j = i - o.left; j < i; j++) {
        const earlier = values[j];
        if (earlier === null || earlier === undefined) {
          isPivot = false;
          break;
        }
        if (kind === "low" ? !(rsi < earlier) : !(rsi > earlier)) {
          isPivot = false;
          break;
        }
      }
      if (!isPivot) continue;
      for (let j = i + 1; j <= i + o.right; j++) {
        const later = values[j]!;
        if (kind === "low" ? !(rsi <= later) : !(rsi >= later)) {
          isPivot = false;
          break;
        }
      }
      if (!isPivot) continue;
      const c = candles[i]!;
      const confirmed = candles[i + o.right]!;
      const pivot: Pivot = {
        index: i,
        kind,
        time: iso(c.timestamp),
        confirmedAt: iso(confirmed.timestamp + step),
        confirmedIndex: i + o.right,
        price: price(i),
        rsi,
      };
      pivots.push(pivot);
      const p = previous;
      previous = pivot;
      if (!p) continue;
      const gap = i - p.index;
      if (gap < o.minGap || gap > o.maxGap) continue;
      const rsiChange = pivot.rsi - p.rsi;
      if (Math.abs(rsiChange) < o.minChange) continue;

      let type: DivergenceType | undefined;
      if (kind === "low") {
        if (pivot.price < p.price && rsiChange > 0) type = "regular-bullish";
        if (pivot.price > p.price && rsiChange < 0) type = "hidden-bullish";
      } else {
        if (pivot.price > p.price && rsiChange < 0) type = "regular-bearish";
        if (pivot.price < p.price && rsiChange > 0) type = "hidden-bearish";
      }
      if (!type || !o.types.includes(type)) continue;

      // A regular divergence ends when a later close passes the second pivot's price.
      let invalidatedAt: string | null = null;
      if (type === "regular-bullish" || type === "regular-bearish") {
        for (let j = i + 1; j < candles.length; j++) {
          const close = candles[j]!.close;
          if (
            (kind === "low" && close < pivot.price) ||
            (kind === "high" && close > pivot.price)
          ) {
            invalidatedAt = iso(candles[j]!.timestamp + step);
            break;
          }
        }
      }
      divergences.push({
        id: type + ":" + pivot.time,
        type,
        previousTime: p.time,
        time: pivot.time,
        confirmedAt: pivot.confirmedAt,
        previousPrice: p.price,
        price: pivot.price,
        previousRsi: p.rsi,
        rsi: pivot.rsi,
        priceChangePercent: ((pivot.price - p.price) / p.price) * 100,
        rsiChange,
        barsBetween: gap,
        invalidatedAt,
      });
    }
  }
  pivots.sort((a, b) => a.index - b.index);
  divergences.sort(
    (a, b) =>
      Date.parse(a.confirmedAt) - Date.parse(b.confirmedAt) ||
      a.id.localeCompare(b.id),
  );
  return { bars, pivots, divergences };
}

function detectDivergences(candles: Candle[], o: PivotOptions) {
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
  const divergences: Divergence[] = [];
  let pivotCount = 0;
  for (const segment of segments) {
    const r = analyseSegment(segment, o);
    bars.push(...r.bars);
    divergences.push(...r.divergences);
    pivotCount += r.pivots.length;
  }
  divergences.sort(
    (a, b) =>
      Date.parse(a.confirmedAt) - Date.parse(b.confirmedAt) ||
      a.id.localeCompare(b.id),
  );
  return { bars, divergences, pivotCount, segments: segments.length };
}



export interface RsiDivergenceQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  period?: number;
  pivot?: number;
  source?: "close" | "high-low";
  types?: DivergenceType[];
  minChange?: number;
  endTime?: string;
  limit?: number;
  includeSeries?: boolean;
}

export function buildRsiDivergence(input: HyperliquidCandle[], startTime: number, endTime: number,
  interval: ComparisonInterval, query: Omit<RsiDivergenceQuery, "coins"> = {}) {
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
  const count = query.count ?? 200;
  const period = query.period ?? 14;
  const pivot = query.pivot ?? 5;
  const requestedStart = endTime - count * step;
  if (candles.length < period + 2 * pivot + 1) throw new Error("Not enough closed candles to detect RSI divergence.");
  const a = detectDivergences(candles, {
    period, left: pivot, right: pivot, minGap: pivot, maxGap: 60,
    minChange: query.minChange ?? 1, source: query.source ?? "close",
    types: query.types ?? TYPES
  });
  const found = a.divergences.filter(d => Date.parse(d.time) >= requestedStart);
  const limit = query.limit ?? 10;
  const latest = a.bars.at(-1)!;
  const selected = candles.filter(c => c.timestamp >= requestedStart).length;
  return {
    status: "ok" as const,
    interval,
    startTime: iso(requestedStart),
    endTime: iso(endTime),
    candleCount: selected,
    missingCandles: Math.max(0, count - selected),
    warmupCandles: candles.length - selected,
    latest: { time: latest.time, close: latest.close, rsi: latest.rsi },
    totalDivergences: found.length,
    divergences: found.slice(-limit).reverse(),
    ...(query.includeSeries ? {
      series: a.bars.filter(b => b.timestamp >= requestedStart).map(b => ({ time: b.time, close: b.close, rsi: b.rsi }))
    } : {})
  };
}
type Result = ReturnType<typeof buildRsiDivergence>;

export async function getRsiDivergence(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: RsiDivergenceQuery,
  now = Date.now()
) {
  const count = query.count ?? 200;
  const period = query.period ?? 14;
  const pivot = query.pivot ?? 5;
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
  check("count", count, 30, 500);
  check("period", period, 2, 50);
  check("pivot", pivot, 1, 10);
  check("limit", limit, 1, 50);
  if (query.minChange !== undefined && (!Number.isFinite(query.minChange) || query.minChange < 0 || query.minChange > 100))
    throw new Error("minChange must be between 0 and 100.");
  if (query.types !== undefined && (!query.types.length || query.types.some(t => !TYPES.includes(t))))
    throw new Error("Specify at least one valid divergence type.");
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");
  const warmup = Math.max(period * 4, 30);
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
          return buildRsiDivergence(candles, window.startTime, window.endTime, interval, query);
        } catch (error) {
          return { interval, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      const successful = timeframes.filter((t): t is Result => t.status === "ok");
      const agreement = TYPES.map(type => ({
        type,
        timeframes: successful.flatMap(t => {
          const latest = t.divergences[0];
          if (!latest || latest.type !== type || latest.invalidatedAt) return [];
          if (Date.parse(t.endTime) - Date.parse(latest.confirmedAt) > 20 * INTERVAL_MS[t.interval]) return [];
          return [{ interval: t.interval, confirmedAt: latest.confirmedAt }];
        })
      })).filter(g => g.timeframes.length > 1);
      return {
        requestedCoin: input, coin: market.coin, market: market.kind,
        status: successful.length === 0 ? "error" as const :
          successful.length === timeframes.length ? "ok" as const : "partial" as const,
        timeframes,
        agreement
      };
    } catch (error) {
      return { requestedCoin: input, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return {
    markets,
    notes: "Calculated from closed candles with Wilder's RSI; divergences are listed newest first. A pivot is confirmed only after the following pivot candles close. Agreement groups matching latest divergences confirmed within the last 20 candles of their timeframe, excluding invalidated ones. Divergence does not predict future prices."
  };
}
