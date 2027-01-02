import type { Candle, RestClient } from "@siebly/hyperliquid-api";
import { comparisonWindow, type ComparisonInterval, type ComparisonMarket } from "./candle-comparison.js";

export interface VolumeProfileQuery {
  coins: string[];
  interval?: ComparisonInterval;
  hours?: number;
  endTime?: string;
  bins?: number;
  valueAreaPct?: number;
}

interface Bar {
  time: number;
  low: number;
  high: number;
  close: number;
  volume: number;
}

function indexOf(price: number, low: number, width: number, count: number): number {
  return Math.min(count - 1, Math.max(0, Math.floor((price - low) / width)));
}

export function buildVolumeProfile(input: Candle[], startTime: number, endTime: number, expected: number,
  requestedBins = 20, valueAreaPct = 70) {
  const unique = new Map<number, Bar>();
  for (const c of input) {
    if (c.t < startTime || c.t >= endTime || c.T >= endTime) continue;
    const low = Number(c.l), high = Number(c.h), close = Number(c.c), volume = Number(c.v), open = Number(c.o);
    if ([c.l, c.h, c.c, c.v, c.o].some(v => v.trim() === "") ||
        ![low, high, close, volume, open].every(Number.isFinite) ||
        low <= 0 || high < low || close < low || close > high || open < low || open > high || volume < 0) {
      throw new Error("Hyperliquid returned a candle with invalid price or volume data.");
    }
    unique.set(c.t, { time: c.t, low, high, close, volume });
  }
  const bars = [...unique.values()].sort((a, b) => a.time - b.time);
  if (!bars.length) {
    return { status: "no closed candles" as const, candleCount: 0, missingCandles: expected };
  }
  const low = Math.min(...bars.map(b => b.low));
  const high = Math.max(...bars.map(b => b.high));
  const count = high === low ? 1 : requestedBins;
  const width = count === 1 && high === low ? 0 : (high - low) / count;
  const bins = Array.from({ length: count }, (_, i) => {
    const from = low + i * width;
    const to = i === count - 1 ? high : low + (i + 1) * width;
    return { from, to, volume: 0, approximateQuoteVolume: 0, sharePct: 0, inValueArea: false };
  });

  for (const bar of bars) {
    if (bar.volume === 0) continue;
    if (bar.high === bar.low || width === 0) {
      const bin = bins[width === 0 ? 0 : indexOf(bar.low, low, width, count)]!;
      bin.volume += bar.volume;
      bin.approximateQuoteVolume += bar.volume * bar.low;
      continue;
    }
    const range = bar.high - bar.low;
    for (const bin of bins) {
      const a = Math.max(bar.low, bin.from);
      const b = Math.min(bar.high, bin.to);
      if (b <= a) continue;
      const volume = bar.volume * (b - a) / range;
      bin.volume += volume;
      bin.approximateQuoteVolume += volume * (a + b) / 2;
    }
  }

  const totalVolume = bins.reduce((s, b) => s + b.volume, 0);
  const totalQuote = bins.reduce((s, b) => s + b.approximateQuoteVolume, 0);
  const last = bars[bars.length - 1]!;
  const metadata = {
    candleCount: bars.length,
    missingCandles: Math.max(0, expected - bars.length),
    firstCandle: new Date(bars[0]!.time).toISOString(),
    lastCandle: new Date(last.time).toISOString(),
    low,
    high,
    lastClose: last.close
  };
  if (totalVolume === 0) {
    return { status: "no volume" as const, ...metadata, totalVolume: 0 };
  }
  for (const bin of bins) bin.sharePct = bin.volume / totalVolume * 100;

  let poc = 0;
  bins.forEach((bin, i) => { if (bin.volume > bins[poc]!.volume) poc = i; });
  let left = poc, right = poc;
  let areaVolume = bins[poc]!.volume;
  bins[poc]!.inValueArea = true;
  while (areaVolume < totalVolume * valueAreaPct / 100 - totalVolume * 1e-12 &&
         (left > 0 || right < bins.length - 1)) {
    const below = left > 0 ? bins[left - 1]!.volume : -1;
    const above = right < bins.length - 1 ? bins[right + 1]!.volume : -1;
    // Equal neighbouring volumes expand downwards first.
    const next = below >= above ? --left : ++right;
    bins[next]!.inValueArea = true;
    areaVolume += bins[next]!.volume;
  }

  const pocBin = bins[poc]!;
  const pocMid = (pocBin.from + pocBin.to) / 2;
  const valueAreaLow = bins[left]!.from;
  const valueAreaHigh = bins[right]!.to;
  const closeIndex = width === 0 ? 0 : indexOf(last.close, low, width, count);
  const levels = bins.map((bin, i) => ({ bin, i }));
  const belowClose = levels.filter(({ bin, i }) => i < closeIndex && bin.volume > 0)
    .sort((a, b) => b.bin.volume - a.bin.volume).slice(0, 3)
    .map(({ bin }) => ({ from: bin.from, to: bin.to, volume: bin.volume }));
  const aboveClose = levels.filter(({ bin, i }) => i > closeIndex && bin.volume > 0)
    .sort((a, b) => b.bin.volume - a.bin.volume).slice(0, 3)
    .map(({ bin }) => ({ from: bin.from, to: bin.to, volume: bin.volume }));

  return {
    status: "ok" as const,
    ...metadata,
    totalVolume,
    approximateQuoteVolume: totalQuote,
    approximateVwap: totalQuote / totalVolume,
    pointOfControl: { from: pocBin.from, to: pocBin.to, midpoint: pocMid, volume: pocBin.volume },
    valueArea: {
      low: valueAreaLow,
      high: valueAreaHigh,
      requestedPct: valueAreaPct,
      actualPct: areaVolume / totalVolume * 100
    },
    lastClosePosition: last.close < valueAreaLow ? "below value area" :
      last.close > valueAreaHigh ? "above value area" : "within value area",
    distanceFromPointOfControlPct: (last.close / pocMid - 1) * 100,
    highestVolumeBelowCloseBin: belowClose,
    highestVolumeAboveCloseBin: aboveClose,
    bins
  };
}

export async function getVolumeProfiles(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: VolumeProfileQuery,
  now = Date.now()
) {
  const { interval = "1h", hours = 168, bins = 20, valueAreaPct = 70 } = query;
  if (!query.coins.length || query.coins.length > 5) throw new Error("Specify between 1 and 5 markets.");
  if (!Number.isInteger(bins) || bins < 5 || bins > 50) throw new Error("bins must be an integer between 5 and 50.");
  if (!Number.isFinite(valueAreaPct) || valueAreaPct < 10 || valueAreaPct > 100) {
    throw new Error("valueAreaPct must be between 10 and 100.");
  }
  if (!Number.isFinite(hours) || hours <= 0) throw new Error("hours must be positive.");
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");
  const window = comparisonWindow(interval, hours, requestedEnd);
  const seen = new Set<string>();
  const results = await Promise.all(query.coins.map(async input => {
    try {
      const market = await resolve(input);
      return { input, market };
    } catch (error) {
      return { input, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  const markets = await Promise.all(results.map(async result => {
    if (!result.market) return { requestedCoin: result.input, status: "error" as const, error: result.error };
    const { coin, kind } = result.market;
    if (seen.has(coin)) return { requestedCoin: result.input, coin, status: "duplicate" as const };
    seen.add(coin);
    try {
      const candles = await client.getCandles({
        coin, interval, startTime: window.startTime, endTime: window.endTime - 1
      });
      return {
        requestedCoin: result.input, coin, market: kind,
        ...buildVolumeProfile(candles, window.startTime, window.endTime, window.expected, bins, valueAreaPct)
      };
    } catch (error) {
      return {
        requestedCoin: result.input, coin, status: "error" as const,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));
  return {
    interval,
    startTime: new Date(window.startTime).toISOString(),
    endTime: new Date(window.endTime).toISOString(),
    markets,
    notes: "Calculated from closed candles. Each candle's volume is distributed evenly across its low to high price range, so the profile and VWAP are estimates rather than tick-level values."
  };
}
