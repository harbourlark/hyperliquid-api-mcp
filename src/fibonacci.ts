import type { Candle, RestClient } from "@siebly/hyperliquid-api";
import { comparisonWindow, INTERVAL_MS, type ComparisonInterval, type ComparisonMarket } from "./candle-comparison.js";

export type FibonacciInterval = ComparisonInterval;
export type FibonacciDirection = "auto" | "up" | "down";

export interface FibonacciQuery {
  coins: string[];
  intervals?: FibonacciInterval[];
  count?: number;
  pivot?: number;
  direction?: FibonacciDirection;
  endTime?: string;
  from?: string;
  to?: string;
}

interface Bar {
  time: number;
  low: number;
  high: number;
  close: number;
}

interface Pivot {
  index: number;
  type: "high" | "low";
  price: number;
}

interface Swing {
  direction: "up" | "down";
  startIndex: number;
  endIndex: number;
  start: number;
  end: number;
  method: "manual" | "pivots" | "range";
}

const RETRACEMENTS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const EXTENSIONS = [1.272, 1.414, 1.618, 2, 2.618];
const iso = (time: number): string => new Date(time).toISOString();

function findSwing(bars: Bar[], step: number, width: number, direction: FibonacciDirection,
  from?: string, to?: string): Swing {
  if (from !== undefined || to !== undefined) {
    if (from === undefined || to === undefined) throw new Error("Set both from and to for manual anchors.");
    const aIndex = bars.findIndex(b => b.time === Date.parse(from));
    const bIndex = bars.findIndex(b => b.time === Date.parse(to));
    const a = bars[aIndex], b = bars[bIndex];
    if (!a || !b || aIndex >= bIndex) {
      throw new Error("Manual anchors must match two returned candle opening times, with from before to.");
    }
    let selected: "up" | "down";
    if (direction === "auto") {
      const first = (a.high + a.low) / 2, second = (b.high + b.low) / 2;
      if (first === second) throw new Error("Cannot determine the direction of these anchors; set direction to up or down.");
      selected = second > first ? "up" : "down";
    } else selected = direction;
    return {
      direction: selected, startIndex: aIndex, endIndex: bIndex,
      start: selected === "up" ? a.low : a.high,
      end: selected === "up" ? b.high : b.low,
      method: "manual"
    };
  }

  const pivots: Pivot[] = [];
  for (let i = width; i < bars.length - width; i++) {
    const c = bars[i]!;
    let high = true, low = true;
    for (let j = i - width; j <= i + width; j++) {
      if (i === j) continue;
      const other = bars[j]!;
      if (other.time !== c.time + (j - i) * step) {
        high = low = false;
        break;
      }
      if (j < i) {
        if (other.high >= c.high) high = false;
        if (other.low <= c.low) low = false;
      } else {
        if (other.high > c.high) high = false;
        if (other.low < c.low) low = false;
      }
    }
    if (high) pivots.push({ index: i, type: "high", price: c.high });
    if (low) pivots.push({ index: i, type: "low", price: c.low });
  }

  for (let end = pivots.length - 1; end > 0; end--) {
    const b = pivots[end]!;
    const selected = b.type === "high" ? "up" : "down";
    if (direction !== "auto" && direction !== selected) continue;
    let a: Pivot | undefined;
    for (let previous = end - 1; previous >= 0; previous--) {
      const p = pivots[previous]!;
      if (p.type !== b.type && p.index < b.index) {
        a = p;
        break;
      }
    }
    if (!a) continue;
    if (!(selected === "up" ? b.price > a.price : b.price < a.price)) continue;
    if (bars[b.index]!.time - bars[a.index]!.time !== (b.index - a.index) * step) continue;
    const swing: Swing = {
      direction: selected, startIndex: a.index, endIndex: b.index,
      start: a.price, end: b.price, method: "pivots"
    };
    for (let i = b.index + 1; i < bars.length; i++) {
      const c = bars[i]!;
      if (c.time !== bars[i - 1]!.time + step) break;
      if (selected === "up" ? c.high > swing.end : c.low < swing.end) {
        swing.end = selected === "up" ? c.high : c.low;
        swing.endIndex = i;
      }
    }
    return swing;
  }

  let low = 0, high = 0;
  bars.forEach((b, i) => {
    if (b.low < bars[low]!.low) low = i;
    if (b.high > bars[high]!.high) high = i;
  });
  if (low === high) throw new Error("The highest and lowest prices are in the same candle; choose manual anchors or another period.");
  const selected = low < high ? "up" : "down";
  if (direction !== "auto" && direction !== selected) {
    throw new Error("No matching swing was found; choose manual anchors or a longer period.");
  }
  return {
    direction: selected,
    startIndex: Math.min(low, high), endIndex: Math.max(low, high),
    start: selected === "up" ? bars[low]!.low : bars[high]!.high,
    end: selected === "up" ? bars[high]!.high : bars[low]!.low,
    method: "range"
  };
}

export function buildFibonacci(input: Candle[], startTime: number, endTime: number, interval: FibonacciInterval,
  options: Pick<FibonacciQuery, "pivot" | "direction" | "from" | "to"> = {}) {
  const step = INTERVAL_MS[interval];
  const width = options.pivot ?? 3;
  const unique = new Map<number, Bar>();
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
  const bars = [...unique.values()].sort((a, b) => a.time - b.time);
  if (bars.length < 2) throw new Error("At least two closed candles are required.");
  const swing = findSwing(bars, step, width, options.direction ?? "auto", options.from, options.to);
  const { start, end, direction } = swing;
  const range = end - start;
  if (!(direction === "up" ? range > 0 : range < 0)) {
    throw new Error("The anchor prices do not match the selected direction.");
  }
  const latest = bars[bars.length - 1]!;
  const after = bars.slice(swing.endIndex + 1);
  const make = (kind: "retracement" | "extension", ratio: number) => {
    const price = kind === "retracement" ? end - range * ratio : start + range * ratio;
    const touches = after.filter(b => b.low <= price && b.high >= price);
    return {
      kind, ratio, price,
      distancePct: (price / latest.close - 1) * 100,
      ...(kind === "retracement" && ratio > 0 && ratio < 1 ? {
        touches: touches.length,
        firstTouch: touches[0] ? iso(touches[0].time) : null
      } : {})
    };
  };
  const retracements = RETRACEMENTS.map(r => make("retracement", r));
  const extensions = EXTENSIONS.map(r => make("extension", r)).filter(l => l.price > 0);
  const levels = [...retracements, ...extensions].sort((a, b) => a.price - b.price);
  const endCandle = bars[swing.endIndex]!;
  const confirmation = endCandle.time + (width + 1) * step;
  const confirmed = swing.method === "pivots" && swing.endIndex + width < bars.length &&
    bars[swing.endIndex + width]!.time === endCandle.time + width * step;
  const zone = [0.5, 0.618].map(r => end - range * r);
  const zoneLow = Math.min(...zone), zoneHigh = Math.max(...zone);
  return {
    status: "ok" as const,
    interval,
    direction,
    method: swing.method,
    startTime: iso(startTime),
    endTime: iso(endTime),
    candleCount: bars.length,
    missingCandles: Math.max(0, Math.round((endTime - startTime) / step) - bars.length),
    swing: {
      start: { price: start, time: iso(bars[swing.startIndex]!.time) },
      end: { price: end, time: iso(endCandle.time) },
      confirmedAt: confirmed ? iso(confirmation) : null
    },
    latest: { price: latest.close, time: iso(latest.time) },
    retracedPct: (end - latest.close) / range * 100,
    invalidated: after.some(b => direction === "up" ? b.close < start : b.close > start),
    zone50To618: { low: zoneLow, high: zoneHigh, containsLatest: latest.close >= zoneLow && latest.close <= zoneHigh },
    nearestBelow: levels.filter(l => l.price <= latest.close).at(-1) ?? null,
    nearestAbove: levels.find(l => l.price > latest.close) ?? null,
    retracements,
    extensions
  };
}

type FibonacciResult = ReturnType<typeof buildFibonacci>;

function groupLevels(results: FibonacciResult[], tolerancePct = 0.25) {
  const groups: { direction: "up" | "down"; price: number; levels: {
    interval: FibonacciInterval; kind: "retracement" | "extension"; ratio: number; price: number
  }[] }[] = [];
  for (const direction of ["up", "down"] as const) {
    const points = results.filter(r => r.direction === direction).flatMap(r =>
      [...r.retracements.filter(l => l.ratio > 0 && l.ratio < 1), ...r.extensions]
        .map(l => ({ interval: r.interval, kind: l.kind, ratio: l.ratio, price: l.price })))
      .sort((a, b) => a.price - b.price);
    let current: typeof points = [];
    const flush = () => {
      if (new Set(current.map(p => p.interval)).size > 1) {
        groups.push({ direction, price: current.reduce((s, p) => s + p.price, 0) / current.length, levels: current });
      }
      current = [];
    };
    for (const p of points) {
      if (current.length && p.price > current[0]!.price * (1 + tolerancePct / 100)) flush();
      current.push(p);
    }
    flush();
  }
  return groups.sort((a, b) =>
    new Set(b.levels.map(l => l.interval)).size - new Set(a.levels.map(l => l.interval)).size ||
    a.price - b.price);
}

export async function getFibonacci(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: FibonacciQuery,
  now = Date.now()
) {
  const { count = 200, pivot = 3, direction = "auto" } = query;
  const intervals = query.intervals ?? ["1h", "4h", "1d"];
  if (!query.coins.length || query.coins.length > 5) throw new Error("Specify between 1 and 5 markets.");
  if (!intervals.length || intervals.length > 5 || new Set(intervals).size !== intervals.length ||
      intervals.some(i => !Object.hasOwn(INTERVAL_MS, i))) {
    throw new Error("Specify between 1 and 5 distinct intervals from 5m, 15m, 1h, 4h and 1d.");
  }
  if (!Number.isInteger(count) || count < 10 || count > 1000) throw new Error("count must be an integer between 10 and 1000.");
  if (!Number.isInteger(pivot) || pivot < 1 || pivot > 20 || pivot * 2 + 1 > count) {
    throw new Error("pivot must be an integer between 1 and 20, with enough candles for both sides.");
  }
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");
  if (query.from !== undefined || query.to !== undefined) {
    if (query.from === undefined || query.to === undefined) throw new Error("Set both from and to for manual anchors.");
    if (query.coins.length !== 1 || intervals.length !== 1) {
      throw new Error("Manual anchors require exactly one coin and one interval.");
    }
    const a = Date.parse(query.from), b = Date.parse(query.to);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a >= b) {
      throw new Error("from and to must be valid timestamps, with from before to.");
    }
  }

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
          return buildFibonacci(candles, window.startTime, window.endTime, interval,
            { pivot, direction, ...(query.from !== undefined ? { from: query.from } : {}),
              ...(query.to !== undefined ? { to: query.to } : {}) });
        } catch (error) {
          return { interval, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      const successful = timeframes.filter((t): t is FibonacciResult => t.status === "ok");
      return {
        requestedCoin: input, coin: market.coin, market: market.kind,
        status: successful.length === 0 ? "error" as const :
          successful.length === timeframes.length ? "ok" as const : "partial" as const,
        timeframes,
        confluence: groupLevels(successful)
      };
    } catch (error) {
      return { requestedCoin: input, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return {
    markets,
    notes: "Calculated from closed candles. Confluence groups levels in the same direction within 0.25% across different timeframes of the same market. These levels describe past price movements and do not predict future prices."
  };
}
