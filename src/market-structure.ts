import type { Candle as HyperliquidCandle, GetCandlesRequest, RestClient } from "@siebly/hyperliquid-api";
import { comparisonWindow, INTERVAL_MS as MARKET_INTERVAL_MS, type ComparisonInterval, type ComparisonMarket } from "./candle-comparison.js";
import { INTERVAL_MS } from "./candle-comparison.js";

interface SourceCandle {
  exchange: string;
  symbol: string;
  interval: ComparisonInterval;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const iso = (time: number): string => new Date(time).toISOString();

type Direction = "bullish" | "bearish";
type Trend = Direction | "undetermined";

export const EVENT_TYPES: [StructureEventType, ...StructureEventType[]] = ["bullish-bos","bearish-bos","bullish-choch","bearish-choch","bullish-initial-break","bearish-initial-break","buy-side-liquidity-sweep","sell-side-liquidity-sweep"] as [StructureEventType, ...StructureEventType[]];

interface Swing {
  id: number;
  kind: "high" | "low";
  price: number;
  time: string;
  confirmedAt: string;
  label: "H" | "HH" | "LH" | "EQH" | "L" | "HL" | "LL" | "EQL";
  segment: number;
  status: "active" | "broken" | "swept";
  resolvedAt: string | null;
}

type StructureEventType =
  | "bullish-bos"
  | "bearish-bos"
  | "bullish-choch"
  | "bearish-choch"
  | "bullish-initial-break"
  | "bearish-initial-break"
  | "buy-side-liquidity-sweep"
  | "sell-side-liquidity-sweep";

interface StructureEvent {
  exchange: string;
  asset: string;
  interval: ComparisonInterval;
  type: StructureEventType;
  time: string;
  level: number;
  candleTime: string;
  close: number;
  extreme: number;
  swingIds: number[];
  previousTrend: Trend;
  trend: Trend;
}

interface StructureSettings {
  swing: number;
  breakBuffer: number;
  tolerance: number;
}

export function calculateMarketStructure(
  input: SourceCandle[],
  asset: string,
  settings: StructureSettings,
  intervals: Record<ComparisonInterval, number> = MARKET_INTERVAL_MS,
) {
  const candles = [...input].sort((a, b) => a.timestamp - b.timestamp);
  const swings: Swing[] = [];
  const events: StructureEvent[] = [];
  let trend: Trend = "undetermined";
  let segmentStart = 0;
  let segment = 0;
  let lastHigh: Swing | undefined;
  let lastLow: Swing | undefined;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (
      ![c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) ||
      c.open <= 0 ||
      c.high <= 0 ||
      c.low <= 0 ||
      c.close <= 0 ||
      c.volume < 0 ||
      c.high < Math.max(c.open, c.close, c.low) ||
      c.low > Math.min(c.open, c.close)
    ) {
      throw new Error(c.exchange + " returned an invalid OHLC candle");
    }
    const step = intervals[c.interval];
    const time = iso(c.timestamp + step);
    const candleTime = iso(c.timestamp);
    const previous = candles[i - 1];
    if (previous && c.timestamp !== previous.timestamp + step) {
      segmentStart = i;
      segment++;
      trend = "undetermined";
      lastHigh = undefined;
      lastLow = undefined;
    }

    const active = () =>
      swings.filter((s) => s.segment === segment && s.status === "active");
    const buffer = settings.breakBuffer / 100;
    const highs = active().filter((s) => s.kind === "high");
    const lows = active().filter((s) => s.kind === "low");

    for (const kind of ["high", "low"] as const) {
      const levels = kind === "high" ? highs : lows;
      const broken = levels.filter((s) =>
        kind === "high"
          ? c.close > s.price * (1 + buffer)
          : c.close < s.price * (1 - buffer),
      );
      const swept = levels.filter((s) =>
        kind === "high"
          ? c.high > s.price && c.close <= s.price
          : c.low < s.price && c.close >= s.price,
      );
      if (swept.length) {
        const selected = swept.reduce((a, b) =>
          kind === "high"
            ? b.price > a.price
              ? b
              : a
            : b.price < a.price
              ? b
              : a,
        );
        for (const s of swept) {
          s.status = "swept";
          s.resolvedAt = time;
        }
        events.push({
          exchange: c.exchange,
          asset,
          interval: c.interval,
          type:
            kind === "high"
              ? "buy-side-liquidity-sweep"
              : "sell-side-liquidity-sweep",
          time,
          level: selected.price,
          candleTime,
          close: c.close,
          extreme: kind === "high" ? c.high : c.low,
          swingIds: swept.map((s) => s.id),
          previousTrend: trend,
          trend,
        });
      }
      if (broken.length) {
        const selected = broken.reduce((a, b) =>
          kind === "high"
            ? b.price > a.price
              ? b
              : a
            : b.price < a.price
              ? b
              : a,
        );
        const direction: Direction = kind === "high" ? "bullish" : "bearish";
        const previousTrend = trend;
        const type: StructureEventType =
          trend === "undetermined"
            ? direction === "bullish"
              ? "bullish-initial-break"
              : "bearish-initial-break"
            : trend === direction
              ? direction === "bullish"
                ? "bullish-bos"
                : "bearish-bos"
              : direction === "bullish"
                ? "bullish-choch"
                : "bearish-choch";
        trend = direction;
        for (const s of broken) {
          s.status = "broken";
          s.resolvedAt = time;
        }
        events.push({
          exchange: c.exchange,
          asset,
          interval: c.interval,
          type,
          time,
          level: selected.price,
          candleTime,
          close: c.close,
          extreme: kind === "high" ? c.high : c.low,
          swingIds: broken.map((s) => s.id),
          previousTrend,
          trend,
        });
      }
    }

    // Confirm a pivot only after the required candles on its right have closed.
    // It becomes available to later candles, which prevents look-ahead bias.
    const p = i - settings.swing;
    if (p - settings.swing < segmentStart) continue;
    const pivot = candles[p]!;
    let high = true;
    let low = true;
    for (let j = p - settings.swing; j <= i; j++) {
      if (j === p) continue;
      const other = candles[j]!;
      if (j < p) {
        if (pivot.high <= other.high) high = false;
        if (pivot.low >= other.low) low = false;
      } else {
        if (pivot.high < other.high) high = false;
        if (pivot.low > other.low) low = false;
      }
    }
    for (const kind of ["high", "low"] as const) {
      if (kind === "high" ? !high : !low) continue;
      const price = kind === "high" ? pivot.high : pivot.low;
      const prior = kind === "high" ? lastHigh : lastLow;
      let label: Swing["label"] = kind === "high" ? "H" : "L";
      if (prior) {
        const difference = (100 * (price - prior.price)) / prior.price;
        if (Math.abs(difference) <= settings.tolerance)
          label = kind === "high" ? "EQH" : "EQL";
        else if (kind === "high") label = difference > 0 ? "HH" : "LH";
        else label = difference > 0 ? "HL" : "LL";
      }
      const swing: Swing = {
        id: swings.length + 1,
        kind,
        price,
        time: iso(pivot.timestamp),
        confirmedAt: time,
        label,
        segment,
        status: "active",
        resolvedAt: null,
      };
      swings.push(swing);
      if (kind === "high") lastHigh = swing;
      else lastLow = swing;
    }
  }

  const active = swings.filter(
    (s) => s.segment === segment && s.status === "active",
  );
  const liquidity: {
    kind: "equal-highs" | "equal-lows";
    lower: number;
    upper: number;
    swingIds: number[];
  }[] = [];
  for (const kind of ["high", "low"] as const) {
    const sorted = active
      .filter((s) => s.kind === kind)
      .sort((a, b) => a.price - b.price);
    let group: Swing[] = [];
    const flush = () => {
      if (group.length >= 2)
        liquidity.push({
          kind: kind === "high" ? "equal-highs" : "equal-lows",
          lower: group[0]!.price,
          upper: group[group.length - 1]!.price,
          swingIds: group.map((s) => s.id),
        });
      group = [];
    };
    for (const s of sorted) {
      const first = group[0];
      if (
        first &&
        ((s.price - first.price) / first.price) * 100 > settings.tolerance
      )
        flush();
      group.push(s);
    }
    flush();
  }

  const last = candles.at(-1);
  let range: {
    low: number;
    high: number;
    midpoint: number;
    position: "premium" | "discount" | "equilibrium" | "outside";
  } | null = null;
  const lastBreak = last
    ? [...events]
        .reverse()
        .find(
          (e) =>
            !e.type.includes("sweep") &&
            Date.parse(e.candleTime) >= candles[segmentStart]!.timestamp,
        )
    : undefined;
  if (last && lastBreak) {
    const bullish = lastBreak.trend === "bullish";
    const anchor = [...swings]
      .reverse()
      .find(
        (swing) =>
          swing.segment === segment &&
          swing.kind === (bullish ? "low" : "high") &&
          Date.parse(swing.confirmedAt) <= Date.parse(lastBreak.candleTime),
      );
    if (anchor) {
      const leg = candles.slice(
        candles.findIndex((c) => iso(c.timestamp) === anchor.time),
      );
      const low = bullish ? anchor.price : Math.min(...leg.map((c) => c.low));
      const high = bullish ? Math.max(...leg.map((c) => c.high)) : anchor.price;
      if (high > low) {
        const midpoint = (low + high) / 2;
        range = {
          low,
          high,
          midpoint,
          position:
            last.close < low || last.close > high
              ? "outside"
              : last.close > midpoint
                ? "premium"
                : last.close < midpoint
                  ? "discount"
                  : "equilibrium",
        };
      }
    }
  }
  const above = last
    ? active
        .filter((s) => s.kind === "high" && s.price >= last.close)
        .sort((a, b) => a.price - b.price)[0]
    : undefined;
  const below = last
    ? active
        .filter((s) => s.kind === "low" && s.price <= last.close)
        .sort((a, b) => b.price - a.price)[0]
    : undefined;
  return {
    trend,
    swings,
    events,
    liquidity,
    range,
    nearestHigh: above?.price ?? null,
    nearestLow: below?.price ?? null,
  };
}


interface Bar { time: number; open: number; high: number; low: number; close: number; volume: number }

export interface MarketStructureQuery {
  coins?: string[];
  intervals?: ComparisonInterval[];
  count?: number;
  swing?: number;
  breakBuffer?: number;
  tolerance?: number;
  endTime?: string;
  limit?: number;
  eventType?: StructureEventType;
}

export function buildMarketStructure(
  input: HyperliquidCandle[],
  startTime: number,
  endTime: number,
  interval: ComparisonInterval,
  query: Omit<MarketStructureQuery, "coins"> = {},
  coin = "BTC"
) {
  const step = INTERVAL_MS[interval];
  const map = new Map<number, Bar>();
  for (const c of input) {
    if (c.t < startTime || c.t >= endTime || c.T >= endTime) continue;
    const bar = { time: c.t, open: Number(c.o), high: Number(c.h), low: Number(c.l), close: Number(c.c), volume: Number(c.v) };
    if ([c.o, c.h, c.l, c.c, c.v].some(v => typeof v !== "string" || v.trim() === "") ||
        !Object.values(bar).every(Number.isFinite) || bar.low <= 0 ||
        bar.high < Math.max(bar.open, bar.close, bar.low) ||
        bar.low > Math.min(bar.open, bar.close) || bar.volume < 0 || bar.time % step !== 0) {
      throw new Error("Hyperliquid returned a candle with invalid price or time data.");
    }
    const existing = map.get(c.t);
    if (existing && JSON.stringify(existing) !== JSON.stringify(bar))
      throw new Error("Hyperliquid returned conflicting candles at " + iso(c.t) + ".");
    map.set(c.t, bar);
  }
  const bars=[...map.values()].sort((a,b)=>a.time-b.time);
  const last=bars[bars.length-1];
  if(!last || last.time+step!==endTime) throw new Error("The latest closed candle is unavailable.");
  const swing=query.swing ?? 3;
  let consecutive=1;
  for(let i=bars.length-1;i>0;i--){
    if(bars[i]!.time!==bars[i-1]!.time+step)break;
    consecutive++;
  }
  if(consecutive<2*swing+1) throw new Error("Market structure needs at least "+(2*swing+1)+" consecutive closed candles; found "+consecutive+".");
  const a=calculateMarketStructure(bars.map(b=>({exchange:"hyperliquid",symbol:coin,interval,timestamp:b.time,open:b.open,high:b.high,low:b.low,close:b.close,volume:b.volume})),coin,{swing,breakBuffer:query.breakBuffer ?? 0,tolerance:query.tolerance ?? 0.2},INTERVAL_MS);
  const events=a.events.filter(e=>query.eventType===undefined || e.type===query.eventType);
  return {
    interval,status:"ok" as const,startTime:iso(startTime),endTime:iso(endTime),
    candlesUsed:bars.length,missingCandles:Math.max(0,Math.round((endTime-startTime)/step)-bars.length),
    close:last.close,trend:a.trend,totalMatchingEvents:events.length,
    events:events.slice(-(query.limit ?? 10)).reverse().map(({exchange,asset,interval:eventInterval,...e})=>e),
    recentSwings:a.swings.slice(-10),liquidity:a.liquidity,range:a.range,
    nearestHigh:a.nearestHigh,nearestLow:a.nearestLow
  };
}

export async function getMarketStructure(
  client: Pick<RestClient, "getCandles">,
  resolve: (coin: string) => Promise<ComparisonMarket>,
  query: MarketStructureQuery = {},
  now = Date.now()
) {
  const coins = query.coins ?? ["BTC"];
  const intervals = query.intervals ?? ["1h", "4h", "1d"];
  const count = query.count ?? 250;
  const swing = query.swing ?? 3;
  const breakBuffer = query.breakBuffer ?? 0;
  const tolerance = query.tolerance ?? 0.2;
  const limit = query.limit ?? 10;
  const integer = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  };
  if (!coins.length || coins.length > 5 || coins.some(c => !c.trim() || c.length > 80))
    throw new Error("Specify between 1 and 5 markets.");
  if (!intervals.length || intervals.length > 5 || new Set(intervals).size !== intervals.length ||
      intervals.some(i => !Object.hasOwn(INTERVAL_MS, i)))
    throw new Error("Specify between 1 and 5 distinct intervals from 5m, 15m, 1h, 4h and 1d.");
  integer("count", count, 10, 1000);
  integer("swing", swing, 1, 20);
  integer("limit", limit, 1, 50);
  if (count < 2 * swing + 1) throw new Error("count must be at least twice swing plus 1.");
  for(const [name,value] of [["breakBuffer",breakBuffer],["tolerance",tolerance]] as const){if(!Number.isFinite(value)||value<0||value>5)throw new Error(name+" must be between 0 and 5.");}
  if(query.eventType!==undefined && !EVENT_TYPES.includes(query.eventType))throw new Error("Unsupported event type.");
  const requestedEnd = query.endTime === undefined ? now : Date.parse(query.endTime);
  if (!Number.isFinite(requestedEnd)) throw new Error("endTime must be a valid timestamp.");
  if (requestedEnd > now) throw new Error("endTime must not be in the future.");

  const seen = new Set<string>();
  const markets = [];
  // Resolve markets sequentially so that aliases for the same market are deduplicated.
  for (const input of coins) {
    try {
      const market = await resolve(input);
      if (seen.has(market.coin)) {
        markets.push({ requestedCoin: input, coin: market.coin, status: "duplicate" as const });
        continue;
      }
      seen.add(market.coin);
      const timeframes = await Promise.all(intervals.map(async interval => {
        try {
          const window = comparisonWindow(interval, count * INTERVAL_MS[interval] / 3_600_000, requestedEnd);
          const request: GetCandlesRequest = {
            coin: market.coin, interval, startTime: window.startTime, endTime: window.endTime - 1
          };
          const candles = await client.getCandles(request);
          if (!Array.isArray(candles)) throw new Error("Hyperliquid returned an invalid candle response.");
          return buildMarketStructure(candles, window.startTime, window.endTime, interval, query, market.coin);
        } catch (error) {
          return {
            interval, status: "error" as const,
            error: error instanceof Error ? error.message : String(error)
          };
        }
      }));
      const successful = timeframes.filter((t): t is ReturnType<typeof buildMarketStructure> => t.status === "ok");
      const comparison = {
        bullish:successful.filter(t=>t.trend==="bullish").map(t=>t.interval),
        bearish:successful.filter(t=>t.trend==="bearish").map(t=>t.interval),
        undetermined:successful.filter(t=>t.trend==="undetermined").map(t=>t.interval),
        error:timeframes.filter(t=>t.status==="error").map(t=>t.interval)
      };
      const complete=successful.length===intervals.length;
      const aligned=complete && comparison.bullish.length===intervals.length ? "bullish" as const :
        complete && comparison.bearish.length===intervals.length ? "bearish" as const : null;
      markets.push({
        requestedCoin: input, coin: market.coin, market: market.kind,
        status: successful.length === 0 ? "error" as const : complete ? "ok" as const : "partial" as const,
        timeframes,
        comparison,
        alignedStructure: aligned,
      });
    } catch (error) {
      markets.push({
        requestedCoin: input, status: "error" as const,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return {
    settings:{swing,breakBuffer,tolerance},markets,
    notes:"Detected from closed candles using confirmed swing points. BOS continues the existing structure; CHoCH reverses it. Liquidity sweeps pass a swing level and close back at or within that level. After a missing candle, calculations restart. Events are listed newest first. alignedStructure is set only when every requested timeframe has the same bullish or bearish structure."
  };
}
