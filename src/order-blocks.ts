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

interface OrderBlockOptions {
  structure: number;
  displacement: number;
}

interface TrackedOrderBlock {
  id: number;
  direction: "bullish" | "bearish";
  low: number;
  high: number;
  price: number;
  originTime: string;
  confirmedAt: string;
  confirmationIndex: number;
  breakLevel: number;
  displacement: number;
  retests: number;
  touching: boolean;
  lastRetest: string | null;
  invalidatedAt: string | null;
  breakerInvalidatedAt: string | null;
  fairValueGap: boolean;
}

interface OrderBlockEvent {
  id: string;
  type: "order-block-detected" | "order-block-retest" | "order-block-invalidated" | "breaker-invalidated";
  time: string;
  blockId: number;
  origin: string;
  direction: "bullish" | "bearish";
  low: number;
  high: number;
  close: number;
}

export function calculateOrderBlocks(input: Candle[], o: OrderBlockOptions) {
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
  const blocks: TrackedOrderBlock[] = [];
  const events: OrderBlockEvent[] = [];
  const used = new Set<number>();
  let atr = 0;
  let samples = 0;

  const emit = (type: OrderBlockEvent["type"], c: Candle, z: TrackedOrderBlock): void => {
    const time = iso(c.timestamp + INTERVAL_MS[c.interval]);
    const origin = z.originTime + ":" + z.direction;
    events.push({
      id: type + ":" + origin + ":" + time,
      type,
      time,
      blockId: z.id,
      origin,
      direction: z.direction,
      low: z.low,
      high: z.high,
      close: c.close,
    });
  };

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    const previous = candles[i - 1];
    const canCompare = previous !== undefined && contiguous(previous, c);
    if (!canCompare) {
      atr = 0;
      samples = 0;
    }

    for (const z of blocks) {
      const bullish = z.direction === "bullish";
      if (z.breakerInvalidatedAt !== null) continue;
      if (z.invalidatedAt !== null) {
        if (bullish ? c.close > z.high : c.close < z.low) {
          z.breakerInvalidatedAt = iso(c.timestamp + INTERVAL_MS[c.interval]);
          emit("breaker-invalidated", c, z);
        }
        continue;
      }
      if (i === z.confirmationIndex + 1 && canCompare && i >= 2) {
        const before = candles[i - 2]!;
        if (bullish ? c.low > before.high : c.high < before.low) z.fairValueGap = true;
      }
      if (bullish ? c.close < z.low : c.close > z.high) {
        z.invalidatedAt = iso(c.timestamp + INTERVAL_MS[c.interval]);
        emit("order-block-invalidated", c, z);
        continue;
      }
      const overlap = bullish ? c.low <= z.high : c.high >= z.low;
      if (overlap && !z.touching) {
        z.retests++;
        z.lastRetest = iso(c.timestamp + INTERVAL_MS[c.interval]);
        emit("order-block-retest", c, z);
      }
      z.touching = overlap;
    }

    const body = c.close - c.open;
    if (samples >= 5 && i >= o.structure && Math.abs(body) > 0 && Math.abs(body) >= atr * o.displacement) {
      let complete = true;
      for (let j = Math.max(1, i - o.structure + 1); j <= i; j++) {
        if (!contiguous(candles[j - 1]!, candles[j]!)) complete = false;
      }
      const bullish = body > 0;
      const prior = candles.slice(i - o.structure, i);
      const breakLevel = bullish
        ? Math.max(...prior.map((b) => b.high))
        : Math.min(...prior.map((b) => b.low));
      if (complete && (bullish ? c.close > breakLevel : c.close < breakLevel)) {
        let originIndex = -1;
        for (let j = i - 1; j >= Math.max(0, i - 10); j--) {
          const b = candles[j]!;
          if (!contiguous(b, candles[j + 1]!)) break;
          if (bullish ? b.close < b.open : b.close > b.open) {
            originIndex = j;
            break;
          }
        }
        if (originIndex >= 0 && !used.has(originIndex)) {
          const origin = candles[originIndex]!;
          const beyond = bullish ? c.close > origin.high : c.close < origin.low;
          let crossed = false;
          for (let j = originIndex + 1; j <= i; j++) {
            const close = candles[j]!.close;
            if (bullish ? close < origin.low : close > origin.high) crossed = true;
          }
          if (beyond && !crossed) {
            used.add(originIndex);
            const twoBefore = candles[i - 2];
            const gap =
              twoBefore !== undefined &&
              i - 2 >= originIndex - 1 &&
              contiguous(twoBefore, candles[i - 1]!) &&
              canCompare &&
              (bullish ? c.low > twoBefore.high : c.high < twoBefore.low);
            const z: TrackedOrderBlock = {
              id: blocks.length + 1,
              direction: bullish ? "bullish" : "bearish",
              low: origin.low,
              high: origin.high,
              price: (origin.low + origin.high) / 2,
              originTime: iso(origin.timestamp),
              confirmedAt: iso(c.timestamp + INTERVAL_MS[c.interval]),
              confirmationIndex: i,
              breakLevel,
              displacement: Math.abs(body) / atr,
              retests: 0,
              touching: bullish ? c.low <= origin.high : c.high >= origin.low,
              lastRetest: null,
              invalidatedAt: null,
              breakerInvalidatedAt: null,
              fairValueGap: gap,
            };
            blocks.push(z);
            emit("order-block-detected", c, z);
          }
        }
      }
    }

    const trueRange = canCompare
      ? Math.max(c.high - c.low, Math.abs(c.high - previous.close), Math.abs(c.low - previous.close))
      : c.high - c.low;
    samples++;
    if (samples <= 14) atr += (trueRange - atr) / samples;
    else atr = (atr * 13 + trueRange) / 14;
  }

  const zones = blocks.map((z) => {
    const close = candles[candles.length - 1]!.close;
    const kind: "active" | "breaker" | "invalidated" =
      z.breakerInvalidatedAt !== null ? "invalidated" : z.invalidatedAt !== null ? "breaker" : "active";
    const edge = close > z.high ? z.high : close < z.low ? z.low : close;
    return {
      id: z.id,
      direction: z.direction,
      kind,
      low: z.low,
      high: z.high,
      price: z.price,
      originTime: z.originTime,
      confirmedAt: z.confirmedAt,
      breakLevel: z.breakLevel,
      displacement: z.displacement,
      retests: z.retests,
      lastRetest: z.lastRetest,
      invalidatedAt: z.invalidatedAt,
      breakerInvalidatedAt: z.breakerInvalidatedAt,
      fairValueGap: z.fairValueGap,
      distancePercent: ((edge - close) / close) * 100,
    };
  });
  const active = zones
    .filter((z) => z.kind === "active")
    .sort((a, b) => Math.abs(a.distancePercent) - Math.abs(b.distancePercent) || b.id - a.id);
  return {
    candles,
    zones,
    events,
    nearestBullish: active.find((z) => z.direction === "bullish") ?? null,
    nearestBearish: active.find((z) => z.direction === "bearish") ?? null,
  };
}

export interface OrderBlocksQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  structure?: number;
  displacement?: number;
  endTime?: string;
  limit?: number;
  maxZones?: number;
  includeSeries?: boolean;
}

function levelSummary(input: Candle[], start: number, end: number, interval: Interval,
  options: { structure?: number; displacement?: number; limit?: number; maxZones?: number; includeSeries?: boolean }) {
  const step = INTERVAL_MS[interval];
  const structure = options.structure ?? 3;
  const displacement = options.displacement ?? 1.5;
  const a = calculateOrderBlocks(input, { structure, displacement });
  if (a.candles.length < structure + 6) throw new Error("Not enough closed candles for order blocks.");
  const latest = a.candles.at(-1)!;
  const stale = latest.timestamp !== end - step;
  const found = a.events.filter(e => Date.parse(e.time) > start);
  const priority = { active: 0, breaker: 1, invalidated: 2 };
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

function validateLevels(o: { count?: number; structure?: number; displacement?: number; limit?: number; maxZones?: number }, defaultCount: number, maxCount: number) {
  const count = o.count ?? defaultCount;
  const structure = o.structure ?? 3;
  const displacement = o.displacement ?? 1.5;
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  };
  check("count", count, 10, maxCount);
  check("structure", structure, 1, 20);
  check("limit", o.limit ?? 10, 1, 50);
  check("maxZones", o.maxZones ?? 10, 1, 50);
  if (!Number.isFinite(displacement) || displacement < 0.1 || displacement > 10)
    throw new Error("displacement must be an ATR multiple between 0.1 and 10.");
  if (count < structure + 6) throw new Error("count must be at least structure plus six.");
}

export function buildOrderBlocks(input: HyperliquidCandle[], startTime: number, endTime: number,
  interval: ComparisonInterval, query: Omit<OrderBlocksQuery, "coins"> = {}) {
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
type Result = ReturnType<typeof buildOrderBlocks>;

export async function getOrderBlocks(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: OrderBlocksQuery,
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
          return buildOrderBlocks(candles, window.startTime, window.endTime, interval, query);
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
    structure: query.structure ?? 3,
    displacement: query.displacement ?? 1,
    markets,
    notes: "Calculated from closed candles. An order block is the high-to-low range of the last opposing candle before a large move measured against average true range. Active, breaker and invalidated order blocks are distinguished by later closes."
  };
}
