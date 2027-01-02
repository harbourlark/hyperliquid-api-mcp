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

interface FairValueGapOptions {
  minSize: number;
}

interface TrackedFairValueGap {
  id: number;
  direction: "bullish" | "bearish";
  low: number;
  high: number;
  price: number;
  sizePercent: number;
  filledPercent: number;
  originTime: string;
  confirmedAt: string;
  retests: number;
  touching: boolean;
  firstTouchAt: string | null;
  lastRetest: string | null;
  midpointAt: string | null;
  filledAt: string | null;
  invertedAt: string | null;
  inverseInvalidatedAt: string | null;
}

interface FairValueGapEvent {
  id: string;
  type:
    | "fair-value-gap-detected"
    | "fair-value-gap-retest"
    | "fair-value-gap-midpoint"
    | "fair-value-gap-filled"
    | "fair-value-gap-inverted"
    | "inverse-fair-value-gap-invalidated";
  time: string;
  gapId: number;
  origin: string;
  direction: "bullish" | "bearish";
  low: number;
  high: number;
  close: number;
  filledPercent: number;
}

export function calculateFairValueGaps(input: Candle[], o: FairValueGapOptions) {
  const candles = [...input].sort((a, b) => a.timestamp - b.timestamp);
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (i > 0 && c.timestamp === candles[i - 1]!.timestamp)
      throw new Error("Duplicate candle at " + iso(c.timestamp));
    if (
      ![c.timestamp, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) ||
      c.low <= 0 ||
      c.high < Math.max(c.open, c.close, c.low) ||
      c.low > Math.min(c.open, c.close) ||
      c.volume < 0
    )
      throw new Error("Invalid candle at " + iso(c.timestamp));
  }
  const contiguous = (a: Candle, b: Candle): boolean =>
    b.timestamp - a.timestamp === INTERVAL_MS[a.interval];
  const gaps: TrackedFairValueGap[] = [];
  const events: FairValueGapEvent[] = [];

  const emit = (type: FairValueGapEvent["type"], c: Candle, z: TrackedFairValueGap): void => {
    const time = iso(c.timestamp + INTERVAL_MS[c.interval]);
    const origin = z.originTime + ":" + z.direction;
    events.push({
      id: type + ":" + origin + ":" + time,
      type,
      time,
      gapId: z.id,
      origin,
      direction: z.direction,
      low: z.low,
      high: z.high,
      close: c.close,
      filledPercent: z.filledPercent,
    });
  };

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    const time = iso(c.timestamp + INTERVAL_MS[c.interval]);

    for (const z of gaps) {
      if (z.inverseInvalidatedAt !== null) continue;
      const bullish = z.direction === "bullish";
      if (z.invertedAt !== null) {
        if (bullish ? c.close > z.high : c.close < z.low) {
          z.inverseInvalidatedAt = time;
          emit("inverse-fair-value-gap-invalidated", c, z);
        }
        continue;
      }

      const overlap = bullish ? c.low <= z.high : c.high >= z.low;
      if (z.filledAt === null && overlap) {
        const penetration = bullish
          ? (z.high - c.low) / (z.high - z.low)
          : (c.high - z.low) / (z.high - z.low);
        // A candle that touches the near boundary exactly has entered the gap.
        z.filledPercent = Math.min(100, Math.max(z.filledPercent, penetration * 100));
        if (z.firstTouchAt === null) z.firstTouchAt = time;
        if (!z.touching) {
          z.retests++;
          z.lastRetest = time;
          emit("fair-value-gap-retest", c, z);
        }
        if (z.midpointAt === null && (bullish ? c.low <= z.price : c.high >= z.price)) {
          z.midpointAt = time;
          emit("fair-value-gap-midpoint", c, z);
        }
        if (bullish ? c.low <= z.low : c.high >= z.high) {
          z.filledPercent = 100;
          z.filledAt = time;
          emit("fair-value-gap-filled", c, z);
        }
      }
      z.touching = overlap;
      if (bullish ? c.close < z.low : c.close > z.high) {
        z.invertedAt = time;
        emit("fair-value-gap-inverted", c, z);
      }
    }

    if (i < 2) continue;
    const first = candles[i - 2]!;
    const middle = candles[i - 1]!;
    if (!contiguous(first, middle) || !contiguous(middle, c)) continue;

    const direction =
      c.low > first.high ? "bullish" : c.high < first.low ? "bearish" : null;
    if (direction === null) continue;
    const low = direction === "bullish" ? first.high : c.high;
    const high = direction === "bullish" ? c.low : first.low;
    const sizePercent = ((high - low) / middle.close) * 100;
    if (sizePercent < o.minSize) continue;

    const z: TrackedFairValueGap = {
      id: gaps.length + 1,
      direction,
      low,
      high,
      price: (low + high) / 2,
      sizePercent,
      filledPercent: 0,
      originTime: iso(middle.timestamp),
      confirmedAt: time,
      retests: 0,
      touching: false,
      firstTouchAt: null,
      lastRetest: null,
      midpointAt: null,
      filledAt: null,
      invertedAt: null,
      inverseInvalidatedAt: null,
    };
    gaps.push(z);
    emit("fair-value-gap-detected", c, z);
  }

  const zones = gaps.map((z) => {
    const close = candles[candles.length - 1]!.close;
    const kind:
      | "untouched"
      | "partial"
      | "filled"
      | "inverse"
      | "invalidated" =
      z.inverseInvalidatedAt !== null
        ? "invalidated"
        : z.invertedAt !== null
          ? "inverse"
          : z.filledAt !== null
            ? "filled"
            : z.firstTouchAt !== null
              ? "partial"
              : "untouched";
    const edge = close > z.high ? z.high : close < z.low ? z.low : close;
    let remainingLow: number | null = null;
    let remainingHigh: number | null = null;
    if (kind === "untouched" || kind === "partial") {
      const filled = ((z.high - z.low) * z.filledPercent) / 100;
      remainingLow = z.direction === "bullish" ? z.low : z.low + filled;
      remainingHigh = z.direction === "bullish" ? z.high - filled : z.high;
    }
    return {
      id: z.id,
      direction: z.direction,
      kind,
      low: z.low,
      high: z.high,
      price: z.price,
      sizePercent: z.sizePercent,
      filledPercent: z.filledPercent,
      remainingLow,
      remainingHigh,
      originTime: z.originTime,
      confirmedAt: z.confirmedAt,
      retests: z.retests,
      firstTouchAt: z.firstTouchAt,
      lastRetest: z.lastRetest,
      midpointAt: z.midpointAt,
      filledAt: z.filledAt,
      invertedAt: z.invertedAt,
      inverseInvalidatedAt: z.inverseInvalidatedAt,
      distancePercent: ((edge - close) / close) * 100,
    };
  });
  // Prefer the nearest unfinished gaps; compare against their remaining ranges.
  const distance = (z: (typeof zones)[number]): number => {
    const close = candles[candles.length - 1]!.close;
    const low = z.remainingLow ?? z.low;
    const high = z.remainingHigh ?? z.high;
    return close > high ? close - high : close < low ? low - close : 0;
  };
  const active = zones
    .filter((z) => z.kind === "untouched" || z.kind === "partial")
    .sort((a, b) => distance(a) - distance(b) || b.id - a.id);
  return {
    candles,
    zones,
    events,
    nearestBullish: active.find((z) => z.direction === "bullish") ?? null,
    nearestBearish: active.find((z) => z.direction === "bearish") ?? null,
  };
}

export interface FairValueGapsQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  minSize?: number;
  endTime?: string;
  limit?: number;
  maxZones?: number;
  includeSeries?: boolean;
}

function levelSummary(input: Candle[], start: number, end: number, interval: Interval,
  options: { minSize?: number; limit?: number; maxZones?: number; includeSeries?: boolean }) {
  const step = INTERVAL_MS[interval];
  const minSize = options.minSize ?? 0.1;
  const a = calculateFairValueGaps(input, { minSize });
  if (a.candles.length < 3) throw new Error("Not enough closed candles for fair value gaps.");
  const latest = a.candles.at(-1)!;
  const stale = latest.timestamp !== end - step;
  const found = a.events.filter(e => Date.parse(e.time) > start);
  const priority = { untouched: 0, partial: 0, inverse: 1, filled: 2, invalidated: 3 };
  const zones = [...a.zones]
    .sort((p, q) => priority[p.kind] - priority[q.kind] || Math.abs(p.distancePercent) - Math.abs(q.distancePercent) || q.id - p.id)
    .slice(0, options.maxZones ?? 10)
    .sort((p, q) => q.price - p.price);
  return {
    stale,
    latest: { time: iso(latest.timestamp), close: latest.close },
    nearestBullish: stale ? null : a.nearestBullish,
    nearestBearish: stale ? null : a.nearestBearish,
    totalZones: a.zones.length,
    zones,
    totalEvents: found.length,
    events: found.slice(-(options.limit ?? 10)).reverse(),
    ...(options.includeSeries ? {
      series: a.candles.map(c => ({ time: iso(c.timestamp), open: c.open, high: c.high, low: c.low, close: c.close }))
    } : {})
  };
}

function validateLevels(o: { count?: number; minSize?: number; limit?: number; maxZones?: number }, defaultCount: number, maxCount: number) {
  const count = o.count ?? defaultCount;
  const minSize = o.minSize ?? 0.1;
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  };
  check("count", count, 10, maxCount);
  check("limit", o.limit ?? 10, 1, 50);
  check("maxZones", o.maxZones ?? 10, 1, 50);
  if (!Number.isFinite(minSize) || minSize < 0 || minSize > 10)
    throw new Error("minSize must be a percentage between 0 and 10.");
}

export function buildFairValueGaps(input: HyperliquidCandle[], startTime: number, endTime: number,
  interval: ComparisonInterval, query: Omit<FairValueGapsQuery, "coins"> = {}) {
  const step = INTERVAL_MS[interval];
  const count = query.count ?? 180;
  const start = endTime - count * step;
  const unique = new Map<number, Candle>();
  for (const c of input) {
    if (c.t < Math.max(startTime, start) || c.t >= endTime || c.T >= endTime) continue;
    const bar: Candle = {
      timestamp: c.t, interval, open: Number(c.o), high: Number(c.h), low: Number(c.l),
      close: Number(c.c), volume: Number(c.v)
    };
    if ([c.o, c.h, c.l, c.c, c.v].some(v => v.trim() === "") ||
        ![bar.timestamp, bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite) ||
        bar.low <= 0 || bar.volume < 0 || bar.high < Math.max(bar.open, bar.close, bar.low) ||
        bar.low > Math.min(bar.open, bar.close) || bar.timestamp % step !== 0) {
      throw new Error("Hyperliquid returned a candle with invalid price or time data.");
    }
    unique.set(c.t, bar);
  }
  const candles = [...unique.values()].sort((a, b) => a.timestamp - b.timestamp);
  return {
    status: "ok" as const,
    interval,
    startTime: iso(start),
    endTime: iso(endTime),
    candleCount: candles.length,
    missingCandles: Math.max(0, count - candles.length),
    ...levelSummary(candles, start, endTime, interval, query)
  };
}
type Result = ReturnType<typeof buildFairValueGaps>;

export async function getFairValueGaps(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: FairValueGapsQuery,
  now = Date.now()
) {
  const count = query.count ?? 180;
  const intervals = query.intervals ?? ["1h", "4h", "1d"];
  if (!query.coins.length || query.coins.length > 5) throw new Error("Specify between 1 and 5 markets.");
  if (!intervals.length || intervals.length > 5 || new Set(intervals).size !== intervals.length ||
      intervals.some(i => !Object.hasOwn(INTERVAL_MS, i)))
    throw new Error("Specify between 1 and 5 distinct intervals from 5m, 15m, 1h, 4h and 1d.");
  validateLevels(query, 180, 500);
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");
  const seen = new Set<string>();
  const markets = await Promise.all(query.coins.map(async input => {
    try {
      const market = await resolve(input);
      if (seen.has(market.coin)) return { requestedCoin: input, coin: market.coin, status: "duplicate" as const };
      seen.add(market.coin);
      const timeframes = await Promise.all(intervals.map(async interval => {
        try {
          const window = comparisonWindow(interval, count * INTERVAL_MS[interval] / 3_600_000, requestedEnd);
          const candles = await client.getCandles({
            coin: market.coin, interval, startTime: window.startTime, endTime: window.endTime - 1
          });
          if (!Array.isArray(candles)) throw new Error("Hyperliquid returned an invalid candle response.");
          return buildFairValueGaps(candles, window.startTime, window.endTime, interval, query);
        } catch (error) {
          return { interval, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      const successful = timeframes.filter((t): t is Result => t.status === "ok");
      return {
        requestedCoin: input, coin: market.coin, market: market.kind,
        status: successful.length === 0 ? "error" as const :
          successful.length === timeframes.length ? "ok" as const : "partial" as const,
        timeframes,
        comparison: successful.map(t => ({
          interval: t.interval, close: t.latest.close,
          nearestBullish: t.nearestBullish, nearestBearish: t.nearestBearish,
          stale: t.stale
        }))
      };
    } catch (error) {
      return { requestedCoin: input, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return {
    minSize: query.minSize ?? 0.1,
    markets,
    notes: "Calculated from closed candles. A bullish fair value gap lies between the high of the first candle and the low of the third; a bearish fair value gap lies between the high of the third candle and the low of the first. Later candles determine how much of each gap has filled. A close beyond the far boundary creates an inverse fair value gap."
  };
}
