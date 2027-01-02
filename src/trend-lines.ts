import type {
  Candle as HyperliquidCandle,
  RestClient,
} from "@siebly/hyperliquid-api";
import {
  comparisonWindow,
  INTERVAL_MS,
  type ComparisonInterval,
  type ComparisonMarket,
} from "./candle-comparison.js";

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

interface TrendLinesOptions {
  tolerance: number;
}

interface TrendPoint {
  time: string;
  price: number;
}

type PatternStatus =
  | "intact"
  | "broken"
  | "retested"
  | "false-break"
  | "superseded"
  | "invalidated"
  | "expired";

interface TrackedPattern {
  id: number;
  pattern: "rising-trend-line" | "falling-trend-line";
  direction: "bullish" | "bearish";
  kind: PatternStatus;
  firstAnchor: TrendPoint;
  secondAnchor: TrendPoint;
  touches: TrendPoint[];
  trendPrice: number | null;
  channelPrice: number | null;
  channelWidth: number;
  slopePerCandle: number;
  slopePercentPerCandle: number;
  originTime: string;
  confirmedAt: string;
  breakoutAt: string | null;
  retestAt: string | null;
  falseBreakAt: string | null;
  endedAt: string | null;
  breakVolumeRatio: number | null;
}

interface TrendLinesEvent {
  id: string;
  type:
    | "trend-line-detected"
    | "trend-line-touched"
    | "trend-line-broken"
    | "trend-line-retested"
    | "trend-line-false-break"
    | "trend-line-superseded"
    | "trend-line-invalidated"
    | "trend-line-expired";
  time: string;
  patternId: number;
  origin: string;
  direction: "bullish" | "bearish";
  trendPrice: number | null;
  close: number;
}

export function calculateTrendLines(input: Candle[], o: TrendLinesOptions) {
  const candles = [...input].sort((a, b) => a.timestamp - b.timestamp);
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (i > 0 && c.timestamp === candles[i - 1]!.timestamp)
      throw new Error("Duplicate candle at " + iso(c.timestamp));
    if (
      ![c.timestamp, c.open, c.high, c.low, c.close, c.volume].every(
        Number.isFinite,
      ) ||
      c.low <= 0 ||
      c.high < Math.max(c.open, c.close, c.low) ||
      c.low > Math.min(c.open, c.close) ||
      c.volume < 0
    )
      throw new Error("Invalid candle at " + iso(c.timestamp));
  }
  const width = 2;
  const tracked: TrackedPattern[] = [];
  const events: TrendLinesEvent[] = [];
  const last = candles.length - 1;
  const finished = (z: TrackedPattern): boolean =>
    z.kind !== "intact" && z.kind !== "broken" && z.kind !== "retested";

  for (const sign of [1, -1]) {
    // Mirror falling trend lines so that every calculated line rises.
    const direction = sign === 1 ? ("bullish" as const) : ("bearish" as const);
    const near = (i: number): number =>
      sign === 1 ? candles[i]!.low : -candles[i]!.high;
    const far = (i: number): number =>
      sign === 1 ? candles[i]!.high : -candles[i]!.low;
    const close = (i: number): number => sign * candles[i]!.close;
    const actual = (v: number): number | null =>
      sign * v > 0 ? sign * v : null;
    const point = (i: number, v = near(i)): TrendPoint => ({
      time: iso(candles[i]!.timestamp),
      price: sign * v,
    });
    const closeTime = (i: number): string =>
      iso(candles[i]!.timestamp + INTERVAL_MS[candles[i]!.interval]);
    const emit = (
      type: TrendLinesEvent["type"],
      i: number,
      z: TrackedPattern,
    ): void => {
      const time = closeTime(i);
      const origin =
        z.originTime + ":" + z.direction + ":" + z.secondAnchor.time;
      events.push({
        id: type + ":" + origin + ":" + time,
        type,
        time,
        patternId: z.id,
        origin,
        direction,
        trendPrice: z.trendPrice,
        close: candles[i]!.close,
      });
    };
    type State = {
      z: TrackedPattern;
      first: number;
      second: number;
      confirmed: number;
      line: (i: number) => number;
    };
    let pivots: number[] = [];
    let current: State | null = null;
    let segment = 0;
    const allowance = (v: number): number => (Math.abs(v) * o.tolerance) / 100;
    const end = (
      s: State,
      i: number,
      kind: PatternStatus,
      type: TrendLinesEvent["type"],
    ): void => {
      s.z.kind = kind;
      s.z.endedAt = closeTime(i);
      emit(type, i, s.z);
      if (current === s) current = null;
    };

    for (let i = 0; i < candles.length; i++) {
      const c = candles[i]!;
      if (
        i > 0 &&
        c.timestamp - candles[i - 1]!.timestamp !== INTERVAL_MS[c.interval]
      ) {
        if (current) end(current, i, "invalidated", "trend-line-invalidated");
        pivots = [];
        segment = i;
      }

      if (current) {
        const s: State = current;
        const z = s.z;
        const v = s.line(i);
        z.trendPrice = actual(v);
        z.channelPrice = actual(v + z.channelWidth);
        const tol = allowance(v);
        if (
          z.trendPrice === null ||
          i - s.confirmed >= 90 ||
          (z.breakoutAt !== null &&
            c.timestamp >=
              Date.parse(z.breakoutAt) + 19 * INTERVAL_MS[c.interval])
        ) {
          end(s, i, "expired", "trend-line-expired");
        } else if (z.breakoutAt === null) {
          if (close(i) < v - tol) {
            z.kind = "broken";
            z.breakoutAt = closeTime(i);
            const previous = candles.slice(Math.max(segment, i - 20), i);
            const average = previous.length
              ? previous.reduce((sum, p) => sum + p.volume, 0) / previous.length
              : 0;
            z.breakVolumeRatio = average > 0 ? c.volume / average : null;
            emit("trend-line-broken", i, z);
          }
        } else if (close(i) > v + tol) {
          z.falseBreakAt = closeTime(i);
          end(s, i, "false-break", "trend-line-false-break");
        } else if (z.retestAt === null && far(i) >= v - tol && close(i) <= v) {
          z.kind = "retested";
          z.retestAt = closeTime(i);
          emit("trend-line-retested", i, z);
        }
      }

      const j = i - width;
      if (j - width < segment) continue;
      let swing = true;
      for (let k = j - width; k <= j + width; k++) {
        if (k === j) continue;
        if (k < j ? near(k) <= near(j) : near(k) < near(j)) {
          swing = false;
          break;
        }
      }
      if (!swing) continue;
      pivots.push(j);
      if (pivots.length > 8) pivots = pivots.slice(-8);

      if (current) {
        const s: State = current;
        if (
          s.z.breakoutAt === null &&
          j > s.second &&
          Math.abs(near(j) - s.line(j)) <= allowance(s.line(j))
        ) {
          s.z.touches.push(point(j));
          emit("trend-line-touched", i, s.z);
          continue;
        }
      }

      type Candidate = {
        first: number;
        second: number;
        slope: number;
        touches: number[];
      };
      const candidates: Candidate[] = [];
      for (const first of pivots.slice(0, -1)) {
        if (j - first < 3 || near(j) <= near(first)) continue;
        const slope = (near(j) - near(first)) / (j - first);
        let crossed = false;
        for (let k = first; k <= i; k++) {
          const v = near(first) + slope * (k - first);
          if (sign * v <= 0 || close(k) < v - allowance(v)) {
            crossed = true;
            break;
          }
        }
        if (crossed) continue;
        const touches = pivots.filter((p) => {
          if (p < first) return false;
          const v = near(first) + slope * (p - first);
          return Math.abs(near(p) - v) <= allowance(v);
        });
        candidates.push({ first, second: j, slope, touches });
      }
      candidates.sort(
        (a, b) => b.touches.length - a.touches.length || a.first - b.first,
      );
      const best = candidates[0];
      if (!best) continue;
      if (current) {
        const s: State = current;
        // Keep an intact line unless a newer line contains more swing points.
        if (s.z.breakoutAt !== null) {
          end(s, i, "expired", "trend-line-expired");
        } else {
          if (best.touches.length <= Math.max(2, s.z.touches.length)) continue;
          end(s, i, "superseded", "trend-line-superseded");
        }
      }

      const line = (k: number): number =>
        near(best.first) + best.slope * (k - best.first);
      let channelWidth = 0;
      for (let k = best.first; k <= i; k++)
        channelWidth = Math.max(channelWidth, far(k) - line(k));
      const v = line(i);
      const z: TrackedPattern = {
        id: tracked.length + 1,
        pattern: sign === 1 ? "rising-trend-line" : "falling-trend-line",
        direction,
        kind: "intact",
        firstAnchor: point(best.first),
        secondAnchor: point(best.second),
        touches: best.touches.map((p) => point(p)),
        trendPrice: actual(v),
        channelPrice: actual(v + channelWidth),
        channelWidth,
        slopePerCandle: sign * best.slope,
        slopePercentPerCandle:
          ((sign * best.slope) / (sign * near(best.first))) * 100,
        originTime: iso(candles[best.first]!.timestamp),
        confirmedAt: closeTime(i),
        breakoutAt: null,
        retestAt: null,
        falseBreakAt: null,
        endedAt: null,
        breakVolumeRatio: null,
      };
      tracked.push(z);
      current = {
        z,
        first: best.first,
        second: best.second,
        confirmed: i,
        line,
      };
      emit("trend-line-detected", i, z);
    }
  }

  tracked.sort(
    (a, b) =>
      Date.parse(a.confirmedAt) - Date.parse(b.confirmedAt) || a.id - b.id,
  );
  const ids = new Map<number, number>();
  tracked.forEach((z, i) => {
    ids.set(z.id, i + 1);
    z.id = i + 1;
  });
  for (const e of events) e.patternId = ids.get(e.patternId)!;
  events.sort(
    (a, b) =>
      Date.parse(a.time) - Date.parse(b.time) || a.patternId - b.patternId,
  );
  const trendLines = tracked.map((z) => {
    const c = candles[last]!.close;
    return {
      ...z,
      distancePercent:
        z.trendPrice === null ? 0 : ((z.trendPrice - c) / c) * 100,
    };
  });
  const active = trendLines
    .filter((z) => !finished(z))
    .sort((a, b) => b.id - a.id);
  return {
    candles,
    trendLines,
    events,
    latestRisingTrendLine:
      active.find((z) => z.direction === "bullish") ?? null,
    latestFallingTrendLine:
      active.find((z) => z.direction === "bearish") ?? null,
  };
}

export interface TrendLinesQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  tolerance?: number;
  endTime?: string;
  limit?: number;
  maxPatterns?: number;
  includeSeries?: boolean;
}

function levelSummary(
  input: Candle[],
  start: number,
  end: number,
  interval: Interval,
  options: {
    tolerance?: number;
    limit?: number;
    maxPatterns?: number;
    includeSeries?: boolean;
  },
) {
  const step = INTERVAL_MS[interval];
  const tolerance = options.tolerance ?? 0.5;
  const a = calculateTrendLines(input, { tolerance });
  if (a.candles.length < 3)
    throw new Error("Not enough closed candles for trend lines.");
  const latest = a.candles.at(-1)!;
  const stale = latest.timestamp !== end - step;
  const found = a.events.filter((e) => Date.parse(e.time) > start);
  const priority: Record<PatternStatus, number> = {
    intact: 0,
    broken: 0,
    retested: 0,
    "false-break": 1,
    superseded: 2,
    invalidated: 2,
    expired: 2,
  };
  const trendLines = [...a.trendLines]
    .sort((p, q) => priority[p.kind] - priority[q.kind] || q.id - p.id)
    .slice(0, options.maxPatterns ?? 10)
    .sort((p, q) => q.id - p.id);
  return {
    stale,
    latest: { time: iso(latest.timestamp), close: latest.close },
    latestRisingTrendLine: stale ? null : a.latestRisingTrendLine,
    latestFallingTrendLine: stale ? null : a.latestFallingTrendLine,
    totalPatterns: a.trendLines.length,
    trendLines,
    totalEvents: found.length,
    events: found.slice(-(options.limit ?? 10)).reverse(),
    ...(options.includeSeries
      ? {
          series: a.candles.map((c) => ({
            time: iso(c.timestamp),
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
          })),
        }
      : {}),
  };
}

function validateLevels(
  o: {
    count?: number;
    tolerance?: number;
    limit?: number;
    maxPatterns?: number;
  },
  defaultCount: number,
  maxCount: number,
) {
  const count = o.count ?? defaultCount;
  const tolerance = o.tolerance ?? 0.5;
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(
        name + " must be an integer between " + min + " and " + max + ".",
      );
  };
  check("count", count, 10, maxCount);
  check("limit", o.limit ?? 10, 1, 50);
  check("maxPatterns", o.maxPatterns ?? 10, 1, 50);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 10)
    throw new Error("tolerance must be a percentage between 0 and 10.");
}

export function buildTrendLines(
  input: HyperliquidCandle[],
  startTime: number,
  endTime: number,
  interval: ComparisonInterval,
  query: Omit<TrendLinesQuery, "coins"> = {},
) {
  const step = INTERVAL_MS[interval];
  const count = query.count ?? 180;
  const start = endTime - count * step;
  const unique = new Map<number, Candle>();
  for (const c of input) {
    if (c.t < Math.max(startTime, start) || c.t >= endTime || c.T >= endTime)
      continue;
    const bar: Candle = {
      timestamp: c.t,
      interval,
      open: Number(c.o),
      high: Number(c.h),
      low: Number(c.l),
      close: Number(c.c),
      volume: Number(c.v),
    };
    if (
      [c.o, c.h, c.l, c.c, c.v].some((v) => v.trim() === "") ||
      ![
        bar.timestamp,
        bar.open,
        bar.high,
        bar.low,
        bar.close,
        bar.volume,
      ].every(Number.isFinite) ||
      bar.low <= 0 ||
      bar.volume < 0 ||
      bar.high < Math.max(bar.open, bar.close, bar.low) ||
      bar.low > Math.min(bar.open, bar.close) ||
      bar.timestamp % step !== 0
    ) {
      throw new Error(
        "Hyperliquid returned a candle with invalid price or time data.",
      );
    }
    unique.set(c.t, bar);
  }
  const candles = [...unique.values()].sort(
    (a, b) => a.timestamp - b.timestamp,
  );
  return {
    status: "ok" as const,
    interval,
    startTime: iso(start),
    endTime: iso(endTime),
    candleCount: candles.length,
    missingCandles: Math.max(0, count - candles.length),
    ...levelSummary(candles, start, endTime, interval, query),
  };
}
type Result = ReturnType<typeof buildTrendLines>;

export async function getTrendLines(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: TrendLinesQuery,
  now = Date.now(),
) {
  const count = query.count ?? 180;
  const intervals = query.intervals ?? ["1h", "4h", "1d"];
  if (!query.coins.length || query.coins.length > 5)
    throw new Error("Specify between 1 and 5 markets.");
  if (
    !intervals.length ||
    intervals.length > 5 ||
    new Set(intervals).size !== intervals.length ||
    intervals.some((i) => !Object.hasOwn(INTERVAL_MS, i))
  )
    throw new Error(
      "Specify between 1 and 5 distinct intervals from 5m, 15m, 1h, 4h and 1d.",
    );
  validateLevels(query, 180, 500);
  const requestedEnd =
    query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd))
    throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");
  const seen = new Set<string>();
  const markets = await Promise.all(
    query.coins.map(async (input) => {
      try {
        const market = await resolve(input);
        if (seen.has(market.coin))
          return {
            requestedCoin: input,
            coin: market.coin,
            status: "duplicate" as const,
          };
        seen.add(market.coin);
        const timeframes = await Promise.all(
          intervals.map(async (interval) => {
            try {
              const window = comparisonWindow(
                interval,
                (count * INTERVAL_MS[interval]) / 3_600_000,
                requestedEnd,
              );
              const candles = await client.getCandles({
                coin: market.coin,
                interval,
                startTime: window.startTime,
                endTime: window.endTime - 1,
              });
              if (!Array.isArray(candles))
                throw new Error(
                  "Hyperliquid returned an invalid candle response.",
                );
              return buildTrendLines(
                candles,
                window.startTime,
                window.endTime,
                interval,
                query,
              );
            } catch (error) {
              return {
                interval,
                status: "error" as const,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }),
        );
        const successful = timeframes.filter(
          (t): t is Result => t.status === "ok",
        );
        return {
          requestedCoin: input,
          coin: market.coin,
          market: market.kind,
          status:
            successful.length === 0
              ? ("error" as const)
              : successful.length === timeframes.length
                ? ("ok" as const)
                : ("partial" as const),
          timeframes,
          comparison: successful.map((t) => ({
            interval: t.interval,
            close: t.latest.close,
            latestRisingTrendLine: t.latestRisingTrendLine,
            latestFallingTrendLine: t.latestFallingTrendLine,
            stale: t.stale,
          })),
        };
      } catch (error) {
        return {
          requestedCoin: input,
          status: "error" as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
  return {
    tolerance: query.tolerance ?? 0.5,
    markets,
    notes:
      "Calculated from closed candles. Rising trend lines connect higher swing lows; falling trend lines connect lower swing highs. Each line includes a parallel channel, touches, closing breaks, retests and false breaks. Projected lines describe historical prices and do not forecast future prices.",
  };
}
