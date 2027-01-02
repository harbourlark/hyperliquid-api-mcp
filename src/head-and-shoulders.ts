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

interface HeadAndShouldersOptions {
  shoulderTolerance: number;
}

interface PatternPoint {
  time: string;
  price: number;
}

type PatternStatus =
  | "awaiting-breakout"
  | "neckline-broken"
  | "neckline-retested"
  | "measured-move-reached"
  | "invalidated"
  | "expired";

interface TrackedPattern {
  id: number;
  pattern: "head-and-shoulders" | "inverse-head-and-shoulders";
  direction: "bullish" | "bearish";
  kind: PatternStatus;
  leftShoulder: PatternPoint;
  firstNeckPoint: PatternPoint;
  head: PatternPoint;
  secondNeckPoint: PatternPoint;
  rightShoulder: PatternPoint;
  shoulderDifferencePercent: number;
  rightToLeftShoulderVolume: number | null;
  neckline: number | null;
  measuredMove: number | null;
  originTime: string;
  confirmedAt: string;
  breakoutAt: string | null;
  retestAt: string | null;
  measuredMoveAt: string | null;
  invalidatedAt: string | null;
}

interface HeadAndShouldersEvent {
  id: string;
  type:
    | "head-and-shoulders-detected"
    | "neckline-broken"
    | "neckline-retested"
    | "measured-move-reached"
    | "head-and-shoulders-invalidated"
    | "head-and-shoulders-expired";
  time: string;
  patternId: number;
  origin: string;
  direction: "bullish" | "bearish";
  neckline: number | null;
  close: number;
}

export function calculateHeadAndShoulders(
  input: Candle[],
  o: HeadAndShouldersOptions,
) {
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
  const events: HeadAndShouldersEvent[] = [];
  const last = candles.length - 1;
  const finished = (z: TrackedPattern): boolean =>
    z.kind === "measured-move-reached" ||
    z.kind === "invalidated" ||
    z.kind === "expired";

  for (const sign of [1, -1]) {
    // Inverse tracked are calculated by reversing the price axis.
    const direction = sign === 1 ? ("bearish" as const) : ("bullish" as const);
    const upper = (i: number): number =>
      sign === 1 ? candles[i]!.high : -candles[i]!.low;
    const lower = (i: number): number =>
      sign === 1 ? candles[i]!.low : -candles[i]!.high;
    const close = (i: number): number => sign * candles[i]!.close;
    const actual = (v: number): number | null =>
      sign * v > 0 ? sign * v : null;
    const point = (i: number, v: number): PatternPoint => ({
      time: iso(candles[i]!.timestamp),
      price: sign * v,
    });
    const closeTime = (i: number): string =>
      iso(candles[i]!.timestamp + INTERVAL_MS[candles[i]!.interval]);
    const emit = (
      type: HeadAndShouldersEvent["type"],
      i: number,
      z: TrackedPattern,
      neckline: number | null,
    ): void => {
      const time = closeTime(i);
      const origin =
        z.originTime +
        ":" +
        z.direction +
        ":" +
        z.head.time +
        ":" +
        z.rightShoulder.time;
      events.push({
        id: type + ":" + origin + ":" + time,
        type,
        time,
        patternId: z.id,
        origin,
        direction,
        neckline,
        close: candles[i]!.close,
      });
    };
    type Pivot = { index: number; peak: boolean; value: number };
    type State = {
      z: TrackedPattern;
      l: Pivot;
      a: Pivot;
      h: Pivot;
      b: Pivot;
      r: Pivot;
      line: (i: number) => number;
      height: number;
      next: number;
      start: number;
    };
    let pivots: Pivot[] = [];
    let states: State[] = [];

    const addPivot = (p: Pivot): void => {
      const previous = pivots.at(-1);
      if (previous && previous.peak === p.peak) {
        if (p.peak ? p.value > previous.value : p.value < previous.value)
          pivots[pivots.length - 1] = p;
      } else {
        pivots.push(p);
      }
      if (pivots.length > 5) pivots = pivots.slice(-5);
    };

    const volume = (i: number): number => {
      const cs = candles.slice(
        Math.max(0, i - 1),
        Math.min(candles.length, i + 2),
      );
      return cs.reduce((sum, c) => sum + c.volume, 0);
    };

    const advance = (s: State, end: number, eventIndex?: number): void => {
      const z = s.z;
      for (; s.next <= end && !finished(z); s.next++) {
        const i = s.next;
        const neck = s.line(i);
        const time = closeTime(i);
        const notify = (type: HeadAndShouldersEvent["type"]) =>
          emit(type, eventIndex ?? i, z, actual(neck));
        z.neckline = actual(neck);
        const duration = Math.max(10, s.r.index - s.l.index);
        if (actual(neck) === null) {
          z.kind = "expired";
          notify("head-and-shoulders-expired");
          continue;
        }
        if (z.breakoutAt === null) {
          if (close(i) > s.r.value) {
            z.kind = "invalidated";
            z.invalidatedAt = time;
            notify("head-and-shoulders-invalidated");
          } else if (close(i) < neck) {
            z.kind = "neckline-broken";
            z.breakoutAt = time;
            z.measuredMove = actual(neck - s.height);
            notify("neckline-broken");
            if (z.measuredMove !== null && lower(i) <= sign * z.measuredMove) {
              z.kind = "measured-move-reached";
              z.measuredMoveAt = time;
              notify("measured-move-reached");
            }
          } else if (i - s.r.index >= duration) {
            z.kind = "expired";
            notify("head-and-shoulders-expired");
          }
          continue;
        }
        if (close(i) > neck) {
          z.kind = "invalidated";
          z.invalidatedAt = time;
          notify("head-and-shoulders-invalidated");
          continue;
        }
        if (z.measuredMove !== null && lower(i) <= sign * z.measuredMove) {
          z.kind = "measured-move-reached";
          z.measuredMoveAt = time;
          notify("measured-move-reached");
          continue;
        }
        if (z.retestAt === null && upper(i) >= neck) {
          z.kind = "neckline-retested";
          z.retestAt = time;
          notify("neckline-retested");
        }
        if (i - s.r.index >= duration * 3) {
          z.kind = "expired";
          notify("head-and-shoulders-expired");
        }
      }
    };

    for (let i = 0; i < candles.length; i++) {
      if (
        i > 0 &&
        candles[i]!.timestamp - candles[i - 1]!.timestamp !==
          INTERVAL_MS[candles[i]!.interval]
      ) {
        for (const s of states) {
          if (!finished(s.z)) {
            s.z.kind = "invalidated";
            s.z.invalidatedAt = closeTime(i);
            emit("head-and-shoulders-invalidated", i, s.z, s.z.neckline);
          }
        }
        pivots = [];
        states = [];
      }
      for (const s of states) advance(s, i);

      const j = i - width;
      if (j < width) continue;
      let contiguous = true;
      for (let k = j - width + 1; k <= i; k++) {
        if (
          candles[k]!.timestamp - candles[k - 1]!.timestamp !==
          INTERVAL_MS[candles[k]!.interval]
        )
          contiguous = false;
      }
      if (!contiguous) continue;
      let peak = true;
      let trough = true;
      for (let k = j - width; k <= i; k++) {
        if (k === j) continue;
        if (k < j) {
          if (upper(j) <= upper(k)) peak = false;
          if (lower(j) >= lower(k)) trough = false;
        } else {
          if (upper(j) < upper(k)) peak = false;
          if (lower(j) > lower(k)) trough = false;
        }
      }
      if (peak && trough) {
        // An outside candle contains both extremes; reset rather than guess their order.
        pivots = [];
        continue;
      }
      if (trough) addPivot({ index: j, peak: false, value: lower(j) });
      if (!peak) continue;
      addPivot({ index: j, peak: true, value: upper(j) });
      if (
        pivots.length < 5 ||
        pivots[4]!.index !== j ||
        pivots[4]!.value !== upper(j)
      )
        continue;

      const [l, a, h, b, r] = pivots as [Pivot, Pivot, Pivot, Pivot, Pivot];
      if (!(h.value > l.value && h.value > r.value)) continue;
      const line = (k: number): number =>
        a.value + ((b.value - a.value) * (k - a.index)) / (b.index - a.index);
      const height = h.value - line(h.index);
      if (height <= 0 || l.value <= line(l.index) || r.value <= line(r.index))
        continue;
      const headPrice = sign * h.value;
      if ((height / headPrice) * 100 < 1) continue;
      if (Math.abs(b.value - a.value) > height * 0.5) continue;
      const leftPrice = sign * l.value;
      const rightPrice = sign * r.value;
      const difference =
        (Math.abs(leftPrice - rightPrice) / ((leftPrice + rightPrice) / 2)) *
        100;
      if (difference > o.shoulderTolerance) continue;
      let valid = true;
      for (let k = l.index + 1; k <= r.index; k++) {
        if (upper(k) > h.value || close(k) < line(k)) {
          valid = false;
          break;
        }
      }
      if (!valid) continue;
      if (states.some((s) => s.h.index === h.index && !finished(s.z))) continue;
      const leftVolume = volume(l.index);
      const z: TrackedPattern = {
        id: tracked.length + 1,
        pattern:
          sign === 1 ? "head-and-shoulders" : "inverse-head-and-shoulders",
        direction,
        kind: "awaiting-breakout",
        leftShoulder: point(l.index, l.value),
        firstNeckPoint: point(a.index, a.value),
        head: point(h.index, h.value),
        secondNeckPoint: point(b.index, b.value),
        rightShoulder: point(r.index, r.value),
        shoulderDifferencePercent: difference,
        rightToLeftShoulderVolume:
          leftVolume > 0 ? volume(r.index) / leftVolume : null,
        neckline: actual(line(r.index)),
        measuredMove: actual(line(r.index) - height),
        originTime: iso(candles[l.index]!.timestamp),
        confirmedAt: closeTime(i),
        breakoutAt: null,
        retestAt: null,
        measuredMoveAt: null,
        invalidatedAt: null,
      };
      tracked.push(z);
      emit("head-and-shoulders-detected", i, z, z.neckline);
      const s: State = {
        z,
        l,
        a,
        h,
        b,
        r,
        line,
        height,
        next: r.index + 1,
        start: l.index,
      };
      states.push(s);
      advance(s, i, i);
    }
  }

  const patterns = tracked.map((z) => {
    const c = candles[last]!.close;
    return {
      ...z,
      distancePercent: z.neckline === null ? 0 : ((z.neckline - c) / c) * 100,
    };
  });
  // Retain active patterns; finished patterns remain available in patterns.
  const active = patterns
    .filter(
      (z) =>
        z.kind === "awaiting-breakout" ||
        z.kind === "neckline-broken" ||
        z.kind === "neckline-retested",
    )
    .sort((a, b) => b.id - a.id);
  events.sort(
    (a, b) =>
      Date.parse(a.time) - Date.parse(b.time) || a.patternId - b.patternId,
  );
  return {
    candles,
    patterns,
    events,
    latestInverse: active.find((z) => z.direction === "bullish") ?? null,
    latestHeadAndShoulders:
      active.find((z) => z.direction === "bearish") ?? null,
  };
}

export interface HeadAndShouldersQuery {
  coins: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  shoulderTolerance?: number;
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
    shoulderTolerance?: number;
    limit?: number;
    maxPatterns?: number;
    includeSeries?: boolean;
  },
) {
  const step = INTERVAL_MS[interval];
  const shoulderTolerance = options.shoulderTolerance ?? 3;
  const a = calculateHeadAndShoulders(input, { shoulderTolerance });
  if (a.candles.length < 3)
    throw new Error("Not enough closed candles for head and shoulders.");
  const latest = a.candles.at(-1)!;
  const stale = latest.timestamp !== end - step;
  const found = a.events.filter((e) => Date.parse(e.time) > start);
  const priority: Record<PatternStatus, number> = {
    "awaiting-breakout": 0,
    "neckline-broken": 0,
    "neckline-retested": 0,
    "measured-move-reached": 1,
    invalidated: 2,
    expired: 2,
  };
  const patterns = [...a.patterns]
    .sort((p, q) => priority[p.kind] - priority[q.kind] || q.id - p.id)
    .slice(0, options.maxPatterns ?? 10)
    .sort((p, q) => q.id - p.id);
  return {
    stale,
    latest: { time: iso(latest.timestamp), close: latest.close },
    latestInverse: stale ? null : a.latestInverse,
    latestHeadAndShoulders: stale ? null : a.latestHeadAndShoulders,
    totalPatterns: a.patterns.length,
    patterns,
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
    shoulderTolerance?: number;
    limit?: number;
    maxPatterns?: number;
  },
  defaultCount: number,
  maxCount: number,
) {
  const count = o.count ?? defaultCount;
  const shoulderTolerance = o.shoulderTolerance ?? 3;
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(
        name + " must be an integer between " + min + " and " + max + ".",
      );
  };
  check("count", count, 10, maxCount);
  check("limit", o.limit ?? 10, 1, 50);
  check("maxPatterns", o.maxPatterns ?? 10, 1, 50);
  if (
    !Number.isFinite(shoulderTolerance) ||
    shoulderTolerance < 0 ||
    shoulderTolerance > 20
  )
    throw new Error("shoulderTolerance must be a percentage between 0 and 20.");
}

export function buildHeadAndShoulders(
  input: HyperliquidCandle[],
  startTime: number,
  endTime: number,
  interval: ComparisonInterval,
  query: Omit<HeadAndShouldersQuery, "coins"> = {},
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
type Result = ReturnType<typeof buildHeadAndShoulders>;

export async function getHeadAndShoulders(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: HeadAndShouldersQuery,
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
              return buildHeadAndShoulders(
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
            latestInverse: t.latestInverse,
            latestHeadAndShoulders: t.latestHeadAndShoulders,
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
    shoulderTolerance: query.shoulderTolerance ?? 3,
    markets,
    notes:
      "Calculated from closed candles. Finds head and shoulders and inverse head and shoulders patterns, connects the two intervening swing points to form a neckline, and tracks closing breakouts, retests, invalidations and measured-move levels. Measured moves are geometric projections, not forecasts.",
  };
}
