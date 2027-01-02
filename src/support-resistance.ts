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

interface LevelOptions {
  pivot: number;
  tolerance: number;
}

interface SwingPoint {
  type: "high" | "low";
  time: string;
  confirmedAt: string;
  price: number;
}

interface TrackedZone {
  id: number;
  low: number;
  high: number;
  priceSum: number;
  swings: SwingPoint[];
  side: "above" | "below";
  lastBreak: "breakout" | "breakdown" | null;
  retested: boolean;
}

interface LevelEvent {
  id: string;
  type: "breakout" | "breakdown" | "support-retest" | "resistance-retest";
  time: string;
  zoneId: number;
  origin: string;
  low: number;
  high: number;
  close: number;
}

export function calculateLevels(input: Candle[], o: LevelOptions) {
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
  const zones: TrackedZone[] = [];
  const swings: SwingPoint[] = [];
  const events: LevelEvent[] = [];
  const toleranceRatio = o.tolerance / 100;

  const emit = (
    type: LevelEvent["type"],
    c: Candle,
    z: TrackedZone,
  ): void => {
    const time = iso(c.timestamp + INTERVAL_MS[c.interval]);
    events.push({
      id: type + ":" + z.id + ":" + time,
      type,
      time,
      zoneId: z.id,
      origin: z.swings[0]!.time + ":" + z.swings[0]!.type,
      low: z.low,
      high: z.high,
      close: c.close,
    });
  };

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    const previous = candles[i - 1];
    const canCompare = previous !== undefined && contiguous(previous, c);
    for (const z of zones) {
      const nextSide =
        c.close > z.high ? "above" : c.close < z.low ? "below" : z.side;
      if (nextSide !== z.side) {
        z.side = nextSide;
        z.lastBreak = nextSide === "above" ? "breakout" : "breakdown";
        z.retested = false;
        if (canCompare) emit(z.lastBreak, c, z);
        else z.lastBreak = null;
      } else if (
        canCompare &&
        z.lastBreak !== null &&
        !z.retested &&
        c.low <= z.high &&
        c.high >= z.low &&
        ((z.lastBreak === "breakout" && c.close > z.high) ||
          (z.lastBreak === "breakdown" && c.close < z.low))
      ) {
        emit(
          z.lastBreak === "breakout" ? "support-retest" : "resistance-retest",
          c,
          z,
        );
        z.retested = true;
      }
    }

    const p = i - o.pivot;
    const first = p - o.pivot;
    if (first < 0) continue;
    let complete = true;
    for (let j = first + 1; j <= i; j++) {
      if (!contiguous(candles[j - 1]!, candles[j]!)) {
        complete = false;
        break;
      }
    }
    if (!complete) continue;
    const middle = candles[p]!;
    let high = true;
    let low = true;
    for (let j = first; j <= i; j++) {
      if (j === p) continue;
      const other = candles[j]!;
      if (j < p) {
        if (other.high >= middle.high) high = false;
        if (other.low <= middle.low) low = false;
      } else {
        if (other.high > middle.high) high = false;
        if (other.low < middle.low) low = false;
      }
    }
    const found: SwingPoint[] = [];
    for (const type of ["high", "low"] as const) {
      if ((type === "high" && high) || (type === "low" && low)) {
        found.push({
          type,
          time: iso(middle.timestamp),
          confirmedAt: iso(c.timestamp + INTERVAL_MS[c.interval]),
          price: type === "high" ? middle.high : middle.low,
        });
      }
    }
    for (const swing of found) {
      swings.push(swing);
      let selected: TrackedZone | undefined;
      let distance = Infinity;
      for (const z of zones) {
        const lowPrice = Math.min(z.low, swing.price);
        const highPrice = Math.max(z.high, swing.price);
        if ((highPrice - lowPrice) / lowPrice > toleranceRatio + 1e-12) continue;
        const delta = Math.abs(z.priceSum / z.swings.length - swing.price);
        if (delta < distance) {
          selected = z;
          distance = delta;
        }
      }
      if (selected) {
        selected.low = Math.min(selected.low, swing.price);
        selected.high = Math.max(selected.high, swing.price);
      selected.priceSum += swing.price;
        selected.swings.push(swing);
        selected.side =
          c.close > selected.high
            ? "above"
            : c.close < selected.low
              ? "below"
              : selected.side;
      } else {
        zones.push({
          id: zones.length + 1,
          low: swing.price,
          high: swing.price,
          priceSum: swing.price,
          swings: [swing],
          side:
            c.close > swing.price
              ? "above"
              : c.close < swing.price
                ? "below"
                : swing.type === "high"
                  ? "below"
                  : "above",
          lastBreak: null,
          retested: false,
        });
      }
    }
  }

  const latest = candles.at(-1);
  const classified = latest
    ? zones.map((z) => {
        const close = latest.close;
        const kind: "support" | "resistance" | "inside" =
          close > z.high ? "support" : close < z.low ? "resistance" : "inside";
        const edge = kind === "support" ? z.high : kind === "resistance" ? z.low : close;
        return {
          id: z.id,
          kind,
          low: z.low,
          high: z.high,
          price: z.priceSum / z.swings.length,
          touches: new Set(z.swings.map((s) => s.time)).size,
          firstTime: z.swings[0]!.time,
          lastTime: z.swings.at(-1)!.time,
          distancePercent: ((edge - close) / close) * 100,
        };
      })
    : [];
  classified.sort((a, b) => b.price - a.price || a.id - b.id);
  const support = classified
    .filter((z) => z.kind === "support")
    .sort((a, b) => b.high - a.high || a.id - b.id);
  const resistance = classified
    .filter((z) => z.kind === "resistance")
    .sort((a, b) => a.low - b.low || a.id - b.id);
  const inside = classified.filter((z) => z.kind === "inside");

  let classicPivots = null;
  if (latest) {
    const { high, low, close } = latest;
    const p = (high + low + close) / 3;
    classicPivots = {
      sourceTime: iso(latest.timestamp),
      forIntervalStarting: iso(latest.timestamp + INTERVAL_MS[latest.interval]),
      resistance3: high + 2 * (p - low),
      resistance2: p + (high - low),
      resistance1: 2 * p - low,
      pivot: p,
      support1: 2 * p - high,
      support2: p - (high - low),
      support3: low - 2 * (high - p),
    };
  }
  return {
    candles,
    zones: classified,
    swings,
    events,
    nearestSupport: support[0] ?? null,
    nearestResistance: resistance[0] ?? null,
    inside,
    classicPivots,
  };
}


export interface SupportResistanceQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  pivot?: number;
  tolerance?: number;
  endTime?: string;
  limit?: number;
  maxZones?: number;
  includeSeries?: boolean;
}

function levelSummary(input: Candle[], start: number, end: number, interval: Interval,
  options: { pivot?: number; tolerance?: number; limit?: number; maxZones?: number; includeSeries?: boolean }) {
  const step = INTERVAL_MS[interval];
  const pivot = options.pivot ?? 3;
  const tolerance = options.tolerance ?? 1;
  const a = calculateLevels(input, { pivot, tolerance });
  if (a.candles.length < 2 * pivot + 1) throw new Error("Not enough closed candles for support and resistance.");
  const latest = a.candles.at(-1)!;
  const stale = latest.timestamp !== end - step;
  const found = a.events.filter(e => Date.parse(e.time) > start);
  const zones = [...a.zones]
    .sort((p, q) => Math.abs(p.distancePercent) - Math.abs(q.distancePercent) || q.touches - p.touches || p.id - q.id)
    .slice(0, options.maxZones ?? 10)
    .sort((p, q) => q.price - p.price);
  return {
    stale,
    latest: { time: iso(latest.timestamp), close: latest.close },
    nearestSupport: stale ? null : a.nearestSupport,
    nearestResistance: stale ? null : a.nearestResistance,
    totalZones: a.zones.length,
    zones,
    classicPivots: stale ? null : a.classicPivots,
    totalEvents: found.length,
    events: found.slice(-(options.limit ?? 10)).reverse(),
    ...(options.includeSeries ? {
      series: a.candles.map(c => ({ time: iso(c.timestamp), open: c.open, high: c.high, low: c.low, close: c.close }))
    } : {})
  };
}

function validateLevels(o: { count?: number; pivot?: number; tolerance?: number; limit?: number; maxZones?: number }, defaultCount: number, maxCount: number) {
  const count = o.count ?? defaultCount;
  const pivot = o.pivot ?? 3;
  const tolerance = o.tolerance ?? 1;
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  };
  check("count", count, 10, maxCount);
  check("pivot", pivot, 1, 20);
  check("limit", o.limit ?? 10, 1, 50);
  check("maxZones", o.maxZones ?? 10, 1, 50);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 10)
    throw new Error("tolerance must be a percentage between 0 and 10.");
  if (count < 2 * pivot + 1) throw new Error("count must be at least twice pivot plus one.");
}

export function buildSupportResistance(input: HyperliquidCandle[], startTime: number, endTime: number,
  interval: ComparisonInterval, query: Omit<SupportResistanceQuery, "coins"> = {}) {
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
type Result = ReturnType<typeof buildSupportResistance>;

export async function getSupportResistance(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: SupportResistanceQuery,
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
          return buildSupportResistance(candles, window.startTime, window.endTime, interval, query);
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
          nearestSupport: t.nearestSupport, nearestResistance: t.nearestResistance,
          classicPivot: t.classicPivots?.pivot ?? null, stale: t.stale
        }))
      };
    } catch (error) {
      return { requestedCoin: input, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return {
    pivot: query.pivot ?? 3,
    tolerance: query.tolerance ?? 1,
    markets,
    notes: "Calculated from closed candles. Swing highs and lows are grouped into zones. Support is below the latest close and resistance is above it. Breakouts and breakdowns require a close beyond the zone. Classic pivot points use the latest closed candle and apply to the following interval."
  };
}
