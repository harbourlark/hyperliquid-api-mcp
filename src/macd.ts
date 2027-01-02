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

interface MacdOptions {
  fast: number;
  slow: number;
  signal: number;
  pivot: number;
}
type SeriesValue = number | null;
interface Bar {
  time: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  fastEma: SeriesValue;
  slowEma: SeriesValue;
  macd: SeriesValue;
  signal: SeriesValue;
  histogram: SeriesValue;
  macdPercent: SeriesValue;
}
type EventType =
  | "bullish-signal-cross"
  | "bearish-signal-cross"
  | "bullish-zero-cross"
  | "bearish-zero-cross"
  | "bullish-divergence"
  | "bearish-divergence";
interface MacdEvent {
  id: string;
  type: EventType;
  time: string;
  confirmedAt: string;
  close: number;
  macd: number;
  signal: SeriesValue;
  histogram: SeriesValue;
  previousPivotTime?: string;
}

function ema(values: SeriesValue[], period: number): SeriesValue[] {
  const result: SeriesValue[] = [];
  const initial: number[] = [];
  let previous: number | undefined;
  const alpha = 2 / (period + 1);
  for (const value of values) {
    if (value === null) {
      result.push(null);
      continue;
    }
    if (previous === undefined) {
      initial.push(value);
      if (initial.length < period) {
        result.push(null);
        continue;
      }
      previous = initial.reduce((sum, v) => sum + v, 0) / period;
    } else {
      previous += alpha * (value - previous);
    }
    result.push(previous);
  }
  return result;
}

function clean(value: number, scale: number): number {
  return Math.abs(value) <= Math.max(Math.abs(scale), 1e-300) * 1e-12
    ? 0
    : value;
}

export function calculateMacd(candles: Candle[], o: MacdOptions) {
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
  const events: MacdEvent[] = [];
  for (const segment of segments) {
    const closes = segment.map((c) => c.close);
    const fast = ema(closes, o.fast);
    const slow = ema(closes, o.slow);
    const macd = closes.map((close, i) => {
      const f = fast[i];
      const s = slow[i];
      return f == null || s == null
        ? null
        : clean(f - s, Math.max(Math.abs(close), Math.abs(f), Math.abs(s)));
    });
    const signal = ema(macd, o.signal);
    const start = bars.length;
    let signalDirection = 0;
    let zeroDirection = 0;
    for (let i = 0; i < segment.length; i++) {
      const c = segment[i]!;
      const m = macd[i] ?? null;
      const s = signal[i] ?? null;
      const h =
        m !== null && s !== null
          ? clean(m - s, Math.max(Math.abs(c.close), Math.abs(m), Math.abs(s)))
          : null;
      const bar: Bar = {
        time: iso(c.timestamp),
        timestamp: c.timestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        fastEma: fast[i] ?? null,
        slowEma: slow[i] ?? null,
        macd: m,
        signal: s,
        histogram: h,
        macdPercent: m !== null && c.close !== 0 ? (m / c.close) * 100 : null,
      };
      bars.push(bar);
      if (m === null) continue;
      const add = (type: EventType) =>
        events.push({
          id: type + ":" + c.timestamp,
          type,
          time: bar.time,
          confirmedAt: iso(c.timestamp + INTERVAL_MS[c.interval]),
          close: c.close,
          macd: m,
          signal: s,
          histogram: h,
        });
      const z = Math.sign(m);
      if (z !== 0) {
        if (zeroDirection !== 0 && z !== zeroDirection)
          add(z > 0 ? "bullish-zero-cross" : "bearish-zero-cross");
        zeroDirection = z;
      }
      if (h !== null) {
        const direction = Math.sign(h);
        if (direction !== 0) {
          if (signalDirection !== 0 && direction !== signalDirection)
            add(
              direction > 0 ? "bullish-signal-cross" : "bearish-signal-cross",
            );
          signalDirection = direction;
        }
      }
    }

    let previousHigh: Bar | undefined;
    let previousLow: Bar | undefined;
    for (let i = o.pivot; i + o.pivot < segment.length; i++) {
      const pivot = bars[start + i]!;
      if (pivot.macd === null) continue;
      let high = true;
      let low = true;
      for (let j = i - o.pivot; j <= i + o.pivot; j++) {
        if (j === i) continue;
        const other = bars[start + j]!;
        if (other.macd === null) {
          high = false;
          low = false;
          break;
        }
        if (j < i) {
          if (other.close >= pivot.close) high = false;
          if (other.close <= pivot.close) low = false;
        } else {
          if (other.close > pivot.close) high = false;
          if (other.close < pivot.close) low = false;
        }
      }
      const confirmed = segment[i + o.pivot]!;
      const divergence = (type: EventType, previous: Bar) => {
        events.push({
          id: type + ":" + pivot.timestamp,
          type,
          time: pivot.time,
          confirmedAt: iso(
            confirmed.timestamp + INTERVAL_MS[confirmed.interval],
          ),
          close: pivot.close,
          macd: pivot.macd!,
          signal: pivot.signal,
          histogram: pivot.histogram,
          previousPivotTime: previous.time,
        });
      };
      if (high) {
        if (
          previousHigh?.macd != null &&
          pivot.close > previousHigh.close &&
          pivot.macd < previousHigh.macd
        )
          divergence("bearish-divergence", previousHigh);
        previousHigh = pivot;
      }
      if (low) {
        if (
          previousLow?.macd != null &&
          pivot.close < previousLow.close &&
          pivot.macd > previousLow.macd
        )
          divergence("bullish-divergence", previousLow);
        previousLow = pivot;
      }
    }
  }
  events.sort(
    (a, b) =>
      Date.parse(a.confirmedAt) - Date.parse(b.confirmedAt) ||
      a.type.localeCompare(b.type),
  );
  const last = bars.at(-1);
  const state: "above" | "below" | "equal" | "unavailable" =
    !last || last.histogram === null
      ? "unavailable"
      : last.histogram > 0
        ? "above"
        : last.histogram < 0
          ? "below"
          : "equal";
  let histogramTrend: "rising" | "falling" | "unchanged" | "unavailable" =
    "unavailable";
  const before = bars.at(-2);
  if (
    last?.histogram != null &&
    before?.histogram != null &&
    segments.length > 0 &&
    (segments.at(-1)?.length ?? 0) >= 2
  ) {
    histogramTrend =
      last.histogram > before.histogram
        ? "rising"
        : last.histogram < before.histogram
          ? "falling"
          : "unchanged";
  }
  return { bars, events, state, histogramTrend, segments: segments.length };
}

export interface MacdQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  fast?: number;
  slow?: number;
  signal?: number;
  pivot?: number;
  endTime?: string;
  limit?: number;
  includeSeries?: boolean;
}

export function buildMacd(input: HyperliquidCandle[], startTime: number, endTime: number,
  interval: ComparisonInterval, query: Omit<MacdQuery, "coins"> = {}) {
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
  const count = query.count ?? 180;
  const fast = query.fast ?? 12;
  const slow = query.slow ?? 26;
  const signal = query.signal ?? 9;
  const pivot = query.pivot ?? 5;
  if (fast >= slow) throw new Error("fast must be smaller than slow.");
  const requestedStart = endTime - count * step;
  if (candles.length < slow + signal - 1) throw new Error("Not enough closed candles for MACD and its signal line.");
  const a = calculateMacd(candles, { fast, slow, signal, pivot });
  const found = a.events.filter(d => Date.parse(d.confirmedAt) > requestedStart);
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
      time: latest.time, close: latest.close, fastEma: latest.fastEma, slowEma: latest.slowEma,
      macd: latest.macd, signal: latest.signal, histogram: latest.histogram, macdPercent: latest.macdPercent,
      macdVsSignal: stale ? "unavailable" as const : a.state,
      histogramTrend: stale ? "unavailable" as const : a.histogramTrend
    },
    totalEvents: found.length,
    events: found.slice(-limit).reverse(),
    ...(query.includeSeries ? {
      series: a.bars.filter(b => b.timestamp >= requestedStart).map(b => ({
        time: b.time, close: b.close, macd: b.macd, signal: b.signal, histogram: b.histogram, macdPercent: b.macdPercent
      }))
    } : {})
  };
}
type Result = ReturnType<typeof buildMacd>;

export async function getMacd(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: MacdQuery,
  now = Date.now()
) {
  const count = query.count ?? 180;
  const fast = query.fast ?? 12;
  const slow = query.slow ?? 26;
  const signal = query.signal ?? 9;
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
  check("count", count, 10, 500);
  check("fast", fast, 2, 199);
  check("slow", slow, 3, 200);
  check("signal", signal, 2, 100);
  check("pivot", pivot, 1, 20);
  check("limit", limit, 1, 50);
  if (fast >= slow) throw new Error("fast must be smaller than slow.");
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");
  const warmup = Math.max(3 * slow + signal, slow + signal + 4 * pivot);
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
          return buildMacd(candles, window.startTime, window.endTime, interval, query);
        } catch (error) {
          return { interval, status: "error" as const, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      const successful = timeframes.filter((t): t is Result => t.status === "ok");
      const comparison = {
        above: successful.filter(t => t.latest.macdVsSignal === "above").map(t => t.interval),
        below: successful.filter(t => t.latest.macdVsSignal === "below").map(t => t.interval),
        equal: successful.filter(t => t.latest.macdVsSignal === "equal").map(t => t.interval),
        unavailable: successful.filter(t => t.latest.macdVsSignal === "unavailable").map(t => t.interval)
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
    fast, slow, signal, pivot,
    markets,
    notes: "Calculated from closed candles. MACD is the fast EMA minus the slow EMA; the signal line is an EMA of MACD, and the histogram is MACD minus the signal line. The comparison indicates whether MACD is above, below or equal to its signal line. Events are listed with the most recently confirmed first. Divergence is confirmed only after the candles following its turning point close. The calculation restarts after a missing candle."
  };
}
