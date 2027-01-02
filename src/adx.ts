import type { Candle as HyperliquidCandle, GetCandlesRequest, RestClient } from "@siebly/hyperliquid-api";
import { comparisonWindow, INTERVAL_MS, type ComparisonInterval, type ComparisonMarket } from "./candle-comparison.js";

const iso = (t: number): string => new Date(t).toISOString();
type Direction = "up" | "down" | "neutral";

export interface AdxQuery {
  coins?: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  period?: number;
  threshold?: number;
  endTime?: string;
  limit?: number;
  includeSeries?: boolean;
}

interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface Point {
  time: string;
  closeTime: string;
  close: number;
  adx: number | null;
  plusDi: number | null;
  minusDi: number | null;
}

interface Event {
  time: string;
  type: "directional-up" | "directional-down" | "trend-strengthened" | "trend-weakened";
  close: number;
  adx: number | null;
}

export function buildAdx(
  input: HyperliquidCandle[],
  startTime: number,
  endTime: number,
  interval: ComparisonInterval,
  query: Omit<AdxQuery, "coins"> = {}
) {
  const step = INTERVAL_MS[interval];
  const period = query.period ?? 14;
  const threshold = query.threshold ?? 25;
  const map = new Map<number, Bar>();
  for (const c of input) {
    if (c.t < startTime || c.t >= endTime || c.T >= endTime) continue;
    const bar = { time: c.t, open: Number(c.o), high: Number(c.h), low: Number(c.l), close: Number(c.c) };
    if ([c.o, c.h, c.l, c.c].some(v => typeof v !== "string" || v.trim() === "") ||
        !Object.values(bar).every(Number.isFinite) || bar.low <= 0 ||
        bar.high < Math.max(bar.open, bar.close, bar.low) ||
        bar.low > Math.min(bar.open, bar.close) || bar.time % step !== 0) {
      throw new Error("Hyperliquid returned a candle with invalid price or time data.");
    }
    const existing = map.get(c.t);
    if (existing && JSON.stringify(existing) !== JSON.stringify(bar))
      throw new Error("Hyperliquid returned conflicting candles at " + iso(c.t) + ".");
    map.set(c.t, bar);
  }
  const bars = [...map.values()].sort((a, b) => a.time - b.time);
  if (!bars.length) throw new Error("No closed candles returned.");
  let start = 0;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i]!.time !== bars[i - 1]!.time + step) start = i;
  }
  const data = bars.slice(start);
  if (data.length < 2 * period)
    throw new Error("ADX needs at least " + 2 * period + " consecutive closed candles; found " + data.length + ".");

  let tr = 0, plus = 0, minus = 0, dxSum = 0;
  let adx: number | null = null;
  let direction = 0;
  const series: Point[] = [];
  const events: Event[] = [];
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!;
    const point: Point = {
      time: iso(c.time), closeTime: iso(c.time + step), close: c.close,
      adx: null, plusDi: null, minusDi: null
    };
    if (i > 0) {
      const p = data[i - 1]!;
      const up = c.high - p.high;
      const down = p.low - c.low;
      const pdm = up > down && up > 0 ? up : 0;
      const mdm = down > up && down > 0 ? down : 0;
      const range = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
      if (i <= period) {
        tr += range;
        plus += pdm;
        minus += mdm;
      } else {
        tr = tr - tr / period + range;
        plus = plus - plus / period + pdm;
        minus = minus - minus / period + mdm;
      }
      if (i >= period) {
        const a = tr === 0 ? 0 : 100 * plus / tr;
        const b = tr === 0 ? 0 : 100 * minus / tr;
        const dx = a + b === 0 ? 0 : 100 * Math.abs(a - b) / (a + b);
        const before = adx;
        if (i <= 2 * period - 1) {
          dxSum += dx;
          if (i === 2 * period - 1) adx = dxSum / period;
        } else if (adx !== null) {
          adx = (adx * (period - 1) + dx) / period;
        }
        point.plusDi = a;
        point.minusDi = b;
        point.adx = adx;
        const add = (type: Event["type"]) => events.push({ time: point.closeTime, type, close: c.close, adx });
        const sign = Math.sign(a - b);
        if (sign !== 0) {
          if (direction !== 0 && sign !== direction) add(sign > 0 ? "directional-up" : "directional-down");
          direction = sign;
        }
        if (before !== null && adx !== null) {
          if (before < threshold && adx >= threshold) add("trend-strengthened");
          if (before >= threshold && adx < threshold) add("trend-weakened");
        }
      }
    }
    series.push(point);
  }
  const last = series.at(-1)!;
  if (data.at(-1)!.time !== endTime - step)
    throw new Error("The latest closed candle for this period is unavailable.");
  const directionOf = (p: Point): Direction =>
    p.plusDi! > p.minusDi! ? "up" : p.plusDi! < p.minusDi! ? "down" : "neutral";
  const current = directionOf(last);
  let consecutive = 0;
  for (let i = series.length - 1; i >= 0; i--) {
    const p = series[i]!;
    if (p.plusDi === null || directionOf(p) !== current) break;
    consecutive++;
  }
  const previous = series.at(-2);
  const limit = query.limit ?? 10;
  return {
    status: "ok" as const,
    interval,
    startTime: iso(startTime),
    endTime: iso(endTime),
    candleCount: bars.length,
    missingCandles: Math.max(0, (endTime - startTime) / step - bars.length),
    candlesUsed: data.length,
    discardedBeforeGap: start,
    latest: {
      ...last,
      adx: last.adx!,
      direction: current,
      strength: last.adx! >= threshold ? "strong" as const : "weak" as const,
      change: previous?.adx != null ? last.adx! - previous.adx : null,
      consecutiveDirectionCandles: consecutive
    },
    events: seriesEvents(events, limit),
    ...(query.includeSeries ? { series } : {})
  };
}

function seriesEvents(events: Event[], limit: number): Event[] {
  return events.slice(-limit).reverse();
}

export async function getAdx(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: AdxQuery = {},
  now = Date.now()
) {
  const coins = query.coins ?? ["BTC"];
  const intervals = query.intervals ?? ["1h", "4h", "1d"];
  const count = query.count ?? 250;
  const period = query.period ?? 14;
  const threshold = query.threshold ?? 25;
  const limit = query.limit ?? 10;
  const integer = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  };
  if (!coins.length || coins.length > 5 || coins.some(c => !c.trim() || c.length > 80))
    throw new Error("Specify between 1 and 5 markets.");
  if (!intervals.length || intervals.length > 5 || new Set(intervals).size !== intervals.length ||
      intervals.some(i => !Object.hasOwn(INTERVAL_MS, i)))
    throw new Error("Specify between 1 and 5 distinct intervals from 5m, 15m, 1h, 4h and 1d.");
  integer("count", count, 10, 1000);
  integer("period", period, 2, 100);
  integer("limit", limit, 1, 50);
  if (count < 2 * period) throw new Error("count must be at least twice period.");
  if (!Number.isFinite(threshold) || threshold < 1 || threshold > 100)
    throw new Error("threshold must be between 1 and 100.");
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");

  const seen = new Set<string>();
  const markets = [];
  // Resolve markets sequentially so that aliases for the same market are deduplicated.
  for (const input of coins) {
    try {
      const market = await resolve(input);
      if (seen.has(market.coin)) {
        markets.push({ requestedCoin: input, coin: market.coin, status: "duplicate" as const });
        continue;
      }
      seen.add(market.coin);
      const timeframes = await Promise.all(intervals.map(async interval => {
        try {
          const window = comparisonWindow(interval, count * INTERVAL_MS[interval] / 3_600_000, requestedEnd);
          const request: GetCandlesRequest = {
            coin: market.coin, interval, startTime: window.startTime, endTime: window.endTime - 1
          };
          const candles = await client.getCandles(request);
          if (!Array.isArray(candles)) throw new Error("Hyperliquid returned an invalid candle response.");
          return buildAdx(candles, window.startTime, window.endTime, interval, query);
        } catch (error) {
          return {
            interval, status: "error" as const,
            error: error instanceof Error ? error.message : String(error)
          };
        }
      }));
      const successful = timeframes.filter((t): t is ReturnType<typeof buildAdx> => t.status === "ok");
      const comparison = {
        up: successful.filter(t => t.latest.direction === "up").map(t => t.interval),
        down: successful.filter(t => t.latest.direction === "down").map(t => t.interval),
        neutral: successful.filter(t => t.latest.direction === "neutral").map(t => t.interval),
        strong: successful.filter(t => t.latest.strength === "strong").map(t => t.interval),
        error: timeframes.filter(t => t.status === "error").map(t => t.interval)
      };
      const complete = successful.length === intervals.length;
      const aligned =
        complete && comparison.up.length === intervals.length ? "up" as const :
        complete && comparison.down.length === intervals.length ? "down" as const : null;
      markets.push({
        requestedCoin: input, coin: market.coin, market: market.kind,
        status: successful.length === 0 ? "error" as const : complete ? "ok" as const : "partial" as const,
        timeframes,
        comparison,
        alignedDirection: aligned,
        strongAlignedTrend: aligned !== null && comparison.strong.length === intervals.length
      });
    } catch (error) {
      markets.push({
        requestedCoin: input, status: "error" as const,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return {
    period, threshold, markets,
    notes: "Calculated from closed candles using Wilder's smoothing. ADX measures trend strength; +DI and -DI show direction. After a missing candle, calculations restart. Events are listed newest first. alignedDirection is set only when every requested timeframe has the same upward or downward direction."
  };
}
