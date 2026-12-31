import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";
import { INTERVAL_MS, type ComparisonInterval, type ComparisonMarket } from "./candle-comparison.js";

type Series = Array<number | null>;

interface Bar {
  time: number;
  close: number;
  high: number;
  low: number;
  volume: number;
}

function sma(values: number[], period: number): Series {
  const out: Series = values.map(() => null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function ema(values: number[], period: number): Series {
  const out: Series = values.map(() => null);
  if (values.length < period) return out;
  let current = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = current;
  const alpha = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    current += alpha * (values[i]! - current);
    out[i] = current;
  }
  return out;
}

function rounded(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Number(value.toPrecision(10));
}

export function calculateIndicators(input: Candle[], interval: ComparisonInterval, now: number, history = 0) {
  const step = INTERVAL_MS[interval];
  const endTime = Math.floor(now / step) * step;
  const unique = new Map<number, Bar>();
  for (const c of input) {
    if (c.t >= endTime || c.T >= endTime) continue;
    const bar = {
      time: c.t,
      close: Number(c.c),
      high: Number(c.h),
      low: Number(c.l),
      volume: Number(c.v)
    };
    if (![bar.time, bar.close, bar.high, bar.low, bar.volume].every(Number.isFinite) ||
        bar.close <= 0 || bar.high <= 0 || bar.low <= 0 || bar.volume < 0 ||
        bar.high < bar.low || bar.close > bar.high || bar.close < bar.low) {
      throw new Error("Hyperliquid returned a candle with invalid price or volume data.");
    }
    unique.set(c.t, bar);
  }
  const all = [...unique.values()].sort((a, b) => a.time - b.time);
  if (!all.length) throw new Error("No closed candles are available for this market and interval.");

  // Restart after a gap so that indicators do not treat separated candles as consecutive.
  let missingCandles = 0;
  let segmentStart = 0;
  for (let i = 1; i < all.length; i++) {
    const gap = Math.round((all[i]!.time - all[i - 1]!.time) / step) - 1;
    if (all[i]!.time - all[i - 1]!.time !== step) {
      missingCandles += Math.max(0, gap);
      segmentStart = i;
    }
  }
  const bars = all.slice(segmentStart);
  const closes = bars.map(b => b.close);
  const n = bars.length;
  const period = 14;

  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);
  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const rsi: Series = Array(n).fill(null);
  const atr: Series = Array(n).fill(null);

  let gain = 0, loss = 0, trueRange = 0;
  for (let i = 1; i < n; i++) {
    const bar = bars[i]!;
    const previous = bars[i - 1]!;
    const change = bar.close - previous.close;
    const g = Math.max(change, 0);
    const l = Math.max(-change, 0);
    const tr = Math.max(bar.high - bar.low, Math.abs(bar.high - previous.close), Math.abs(bar.low - previous.close));
    if (i <= period) {
      gain += g / period;
      loss += l / period;
      trueRange += tr / period;
    } else {
      gain = (gain * (period - 1) + g) / period;
      loss = (loss * (period - 1) + l) / period;
      trueRange = (trueRange * (period - 1) + tr) / period;
    }
    if (i >= period) {
      rsi[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
      atr[i] = trueRange;
    }
  }

  const macd: Series = closes.map((_, i) => {
    const fast = ema12[i], slow = ema26[i];
    return fast !== null && fast !== undefined && slow !== null && slow !== undefined ? fast - slow : null;
  });
  const signal: Series = Array(n).fill(null);
  if (n >= 26) {
    const values = ema(macd.slice(25) as number[], 9);
    values.forEach((v, i) => { signal[i + 25] = v; });
  }

  const points = bars.map((bar, i) => {
    const middle = sma20[i] ?? null;
    let upper: number | null = null, lower: number | null = null, bandwidth: number | null = null, percentB: number | null = null;
    if (middle !== null) {
      let variance = 0;
      for (let j = i - 19; j <= i; j++) variance += (closes[j]! - middle) ** 2;
      const deviation = Math.sqrt(variance / 20);
      upper = middle + 2 * deviation;
      lower = middle - 2 * deviation;
      bandwidth = ((upper - lower) / middle) * 100;
      percentB = upper === lower ? null : (bar.close - lower) / (upper - lower);
    }
    let relativeVolume: number | null = null;
    if (i >= 20) {
      const previousVolume = bars.slice(i - 20, i).reduce((sum, b) => sum + b.volume, 0) / 20;
      relativeVolume = previousVolume > 0 ? bar.volume / previousVolume : null;
    }
    const m = macd[i] ?? null, s = signal[i] ?? null;
    const a = atr[i] ?? null;
    return {
      openTime: new Date(bar.time).toISOString(),
      closeTime: new Date(bar.time + step).toISOString(),
      close: bar.close,
      sma20: rounded(middle),
      sma50: rounded(sma50[i]),
      sma200: rounded(sma200[i]),
      ema12: rounded(ema12[i]),
      ema26: rounded(ema26[i]),
      rsi14: rounded(rsi[i]),
      macd: {
        line: rounded(m),
        signal: rounded(s),
        histogram: rounded(m !== null && s !== null ? m - s : null)
      },
      bollinger20: {
        upper: rounded(upper),
        middle: rounded(middle),
        lower: rounded(lower),
        bandwidthPct: rounded(bandwidth),
        percentB: rounded(percentB)
      },
      atr14: rounded(a),
      atr14Pct: rounded(a === null ? null : (a / bar.close) * 100),
      volume: bar.volume,
      relativeVolume20: rounded(relativeVolume)
    };
  });

  const latest = points[n - 1]!;
  const previous = points[n - 2];
  let macdCrossover: "above signal" | "below signal" | null = null;
  const h0 = previous?.macd.histogram, h1 = latest.macd.histogram;
  if (h0 !== null && h0 !== undefined && h1 !== null) {
    if (h0 <= 0 && h1 > 0) macdCrossover = "above signal";
    else if (h0 >= 0 && h1 < 0) macdCrossover = "below signal";
  }

  return {
    interval,
    candleCount: n,
    missingCandles,
    stale: bars[n - 1]!.time + step < endTime,
    latest,
    macdCrossover,
    ...(history > 0 ? { history: points.slice(Math.max(0, n - 1 - history), n - 1) } : {})
  };
}

export async function getTechnicalIndicators(
  client: { getCandles(params: GetCandlesRequest): Promise<Candle[]> },
  requested: string[],
  resolve: (coin: string) => Promise<ComparisonMarket>,
  requestedIntervals: ComparisonInterval[],
  history = 0,
  now = Date.now()
) {
  const intervals = [...new Set(requestedIntervals)];
  if (!requested.length || requested.length > 5 || !intervals.length || intervals.length > 5) {
    throw new Error("Choose between 1 and 5 markets and between 1 and 5 intervals.");
  }
  if (requested.length * intervals.length > 15) {
    throw new Error("Request at most 15 market and interval combinations at a time.");
  }
  if (!Number.isInteger(history) || history < 0 || history > 20) {
    throw new Error("history must be an integer between 0 and 20.");
  }

  type Job = { coin: string; market: string; interval: ComparisonInterval };
  const jobs: Job[] = [];
  const errors: Array<{ coin: string; interval?: ComparisonInterval; error: string }> = [];
  const seen = new Set<string>();
  const resolutions = await Promise.allSettled(requested.map(coin => resolve(coin)));
  resolutions.forEach((result, index) => {
    if (result.status === "rejected") {
      errors.push({
        coin: requested[index]!,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason)
      });
    } else if (!seen.has(result.value.coin)) {
      seen.add(result.value.coin);
      for (const interval of intervals) {
        jobs.push({ coin: result.value.coin, market: result.value.kind, interval });
      }
    }
  });

  const results: Array<Record<string, unknown> | undefined> = Array(jobs.length);
  for (let start = 0; start < jobs.length; start += 3) {
    await Promise.all(jobs.slice(start, start + 3).map(async (job, offset) => {
      const step = INTERVAL_MS[job.interval];
      const endTime = Math.floor(now / step) * step;
      try {
        // Fetch 500 candles to warm up the 200-period and exponentially smoothed indicators.
        const candles = await client.getCandles({
          coin: job.coin,
          interval: job.interval,
          startTime: endTime - 500 * step,
          endTime: endTime - 1
        });
        results[start + offset] = {
          coin: job.coin,
          market: job.market,
          ...calculateIndicators(candles, job.interval, now, history)
        };
      } catch (error) {
        errors.push({
          coin: job.coin,
          interval: job.interval,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }));
  }
  const successful = results.filter((r): r is Record<string, unknown> => r !== undefined);
  if (!successful.length) {
    throw new Error(errors.map(e => e.coin + (e.interval ? " " + e.interval : "") + ": " + e.error).join("; "));
  }
  return { closedCandlesOnly: true, results: successful, errors };
}
