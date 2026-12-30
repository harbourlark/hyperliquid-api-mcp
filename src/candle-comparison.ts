import type { Candle, GetCandlesRequest } from "@siebly/hyperliquid-api";

export type ComparisonInterval = "5m" | "15m" | "1h" | "4h" | "1d";

const HOUR = 3_600_000;
export const INTERVAL_MS: Record<ComparisonInterval, number> = {
  "5m": 300_000,
  "15m": 900_000,
  "1h": HOUR,
  "4h": 4 * HOUR,
  "1d": 24 * HOUR
};

export interface ComparisonMarket {
  coin: string;
  kind: string;
}

export const MAX_COMPARISON_CANDLES = 1000;

export function comparisonWindow(interval: ComparisonInterval, hours: number, now: number) {
  const step = INTERVAL_MS[interval];
  const expected = Math.ceil(hours * HOUR / step);
  if (expected > MAX_COMPARISON_CANDLES) {
    throw new Error("Choose a shorter lookback or a longer candle interval (maximum 1000 candles per market).");
  }
  const endTime = Math.floor(now / step) * step;
  return { startTime: endTime - expected * step, endTime, expected };
}

export function summariseCandles(input: Candle[], startTime: number, endTime: number, expected: number) {
  const unique = new Map<number, Candle>();
  for (const candle of input) {
    if (candle.t >= startTime && candle.t < endTime && candle.T < endTime) unique.set(candle.t, candle);
  }
  const candles = [...unique.values()].sort((a, b) => a.t - b.t);
  const returns = new Map<string, number>();
  if (candles.length === 0) {
    return { summary: { candleCount: 0, status: "no closed candles" as const }, returns };
  }

  let baseVolume = 0;
  let quoteVolume = 0;
  let trades = 0;
  let high = -Infinity;
  let low = Infinity;
  let peak = Number(candles[0]!.o);
  let maxDrawdown = 0;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    const open = Number(c.o), close = Number(c.c), h = Number(c.h), l = Number(c.l), volume = Number(c.v);
    if (![open, close, h, l, volume].every(Number.isFinite) || open <= 0 || close <= 0) {
      throw new Error("Hyperliquid returned a candle with invalid price or volume data.");
    }
    high = Math.max(high, h);
    low = Math.min(low, l);
    baseVolume += volume;
    quoteVolume += volume * (h + l + close) / 3;
    trades += c.n;
    peak = Math.max(peak, close);
    maxDrawdown = Math.max(maxDrawdown, (peak - close) / peak);
    const previous = candles[i - 1];
    if (previous && previous.T + 1 === c.t) {
      returns.set(String(c.t), Math.log(close / Number(previous.c)));
    }
  }

  const first = candles[0]!;
  const last = candles[candles.length - 1]!;
  const values = [...returns.values()];
  const mean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const volatility = values.length >= 2
    ? Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)) * 100
    : null;

  return {
    returns,
    summary: {
      status: "ok" as const,
      candleCount: candles.length,
      missingCandles: Math.max(0, expected - candles.length),
      firstCandle: new Date(first.t).toISOString(),
      lastCandle: new Date(last.t).toISOString(),
      open: Number(first.o),
      close: Number(last.c),
      high,
      low,
      changePct: (Number(last.c) / Number(first.o) - 1) * 100,
      baseVolume,
      approximateQuoteVolume: quoteVolume,
      trades,
      volatilityPctPerCandle: volatility,
      maxCloseDrawdownPct: maxDrawdown * 100
    }
  };
}

export function correlate(a: Map<string, number>, b: Map<string, number>) {
  const x: number[] = [];
  const y: number[] = [];
  for (const [key, value] of a) {
    const other = b.get(key);
    if (other !== undefined) {
      x.push(value);
      y.push(other);
    }
  }
  if (x.length < 3) return { correlation: null, samples: x.length };
  const mx = x.reduce((s, v) => s + v, 0) / x.length;
  const my = y.reduce((s, v) => s + v, 0) / y.length;
  let xx = 0, yy = 0, xy = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i]! - mx, dy = y[i]! - my;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  const correlation = xx === 0 || yy === 0 ? null : Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy)));
  return { correlation, samples: x.length };
}

export async function compareCandles(
  client: { getCandles(params: GetCandlesRequest): Promise<Candle[]> },
  requested: string[],
  resolve: (coin: string) => Promise<ComparisonMarket>,
  interval: ComparisonInterval,
  hours: number,
  now = Date.now()
) {
  const window = comparisonWindow(interval, hours, now);
  const seen = new Set<string>();
  const markets: Array<ComparisonMarket | { requested: string; error: string }> = [];
  const resolved = await Promise.allSettled(requested.map(coin => resolve(coin)));
  resolved.forEach((result, index) => {
    if (result.status === "rejected") {
      markets.push({ requested: requested[index]!, error: result.reason instanceof Error ? result.reason.message : String(result.reason) });
    } else if (!seen.has(result.value.coin)) {
      seen.add(result.value.coin);
      markets.push(result.value);
    }
  });

  const results: Array<Record<string, unknown>> = [];
  const series = new Map<string, Map<string, number>>();
  const errors: Array<{ coin: string; error: string }> = [];
  // Limit concurrency because Hyperliquid weights candle requests by returned history.
  for (let start = 0; start < markets.length; start += 3) {
    const batch = markets.slice(start, start + 3);
    await Promise.all(batch.map(async (market, offset) => {
      const index = start + offset;
      if ("error" in market) {
        errors.push({ coin: market.requested, error: market.error });
        return;
      }
      try {
        const candles = await client.getCandles({
          coin: market.coin,
          interval,
          startTime: window.startTime,
          endTime: window.endTime - 1
        });
        const { summary, returns } = summariseCandles(candles, window.startTime, window.endTime, window.expected);
        results[index] = { coin: market.coin, market: market.kind, ...summary };
        series.set(market.coin, returns);
      } catch (error) {
        errors.push({ coin: market.coin, error: error instanceof Error ? error.message : String(error) });
      }
    }));
  }

  const successful = results.filter(Boolean);
  if (successful.length === 0) {
    throw new Error(errors.map(e => e.coin + ": " + e.error).join("; ") || "No markets were returned.");
  }
  // Use the first successful market in request order as the benchmark.
  const firstCoin = successful[0]!.coin as string;
  const reference = series.get(firstCoin)!;
  const comparisons = successful.slice(1).map(row => {
    const coin = row.coin as string;
    return {
      coin,
      benchmark: firstCoin,
      ...correlate(series.get(coin)!, reference),
      changeDifferencePctPoints:
        typeof row.changePct === "number" && typeof successful[0]!.changePct === "number"
          ? row.changePct - successful[0]!.changePct
          : null
    };
  });

  return {
    interval,
    startTime: new Date(window.startTime).toISOString(),
    endTime: new Date(window.endTime).toISOString(),
    closedCandlesOnly: true,
    markets: successful,
    comparisons,
    errors
  };
}
