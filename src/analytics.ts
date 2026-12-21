/**
 * Pure analytics helpers for the v1.1.0 market analysis tools.
 * Kept free of network and MCP code so they can be unit checked directly.
 */

export interface BookLevel {
  px: string;
  sz: string;
  n?: number;
}

export type Side = "buy" | "sell";

/** Hyperliquid base tier perpetual fees (tier 0), expressed as fractions. */
export const BASE_TAKER_FEE_RATE = 0.00045;
export const BASE_MAKER_FEE_RATE = 0.00015;

export interface SlippageInput {
  coin: string;
  side: Side;
  /** Order size in coin units. Provide either size or notionalUsd. */
  size?: number;
  /** Order size in USD notional. Provide either size or notionalUsd. */
  notionalUsd?: number;
}

export interface FillLevel {
  px: number;
  size: number;
  notionalUsd: number;
}

export interface SlippageEstimate {
  coin: string;
  side: Side;
  requestedSize: number | null;
  requestedNotionalUsd: number | null;
  filledSize: number;
  filledNotionalUsd: number;
  fullyFilled: boolean;
  unfilledSize: number | null;
  unfilledNotionalUsd: number | null;
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadBps: number;
  vwapFillPrice: number;
  worstFillPrice: number;
  estimatedSlippageBps: number;
  priceImpactBps: number;
  levelsWalked: number;
  fills: FillLevel[];
  estimatedTakerFeeUsd: number;
  estimatedMakerFeeUsd: number;
  feeBasis: string;
  visibleDepthSize: number;
  visibleDepthNotionalUsd: number;
}

function round(value: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round((value + Number.EPSILON) * f) / f;
}

/**
 * Walks one side of an L2 book and estimates the average fill price for a
 * market order. Buys lift asks, sells hit bids.
 */
export function estimateSlippage(
  book: { levels: [BookLevel[], BookLevel[]] },
  input: SlippageInput
): SlippageEstimate {
  const hasSize = input.size !== undefined;
  const hasNotional = input.notionalUsd !== undefined;
  if (hasSize === hasNotional) {
    throw new Error("Provide exactly one of size or notionalUsd");
  }
  if (hasSize && !(input.size! > 0)) throw new Error("size must be greater than 0");
  if (hasNotional && !(input.notionalUsd! > 0)) throw new Error("notionalUsd must be greater than 0");

  const [bids, asks] = book.levels;
  if (!bids.length || !asks.length) {
    throw new Error(`Order book for ${input.coin} has an empty side`);
  }

  const bestBid = Number(bids[0].px);
  const bestAsk = Number(asks[0].px);
  const midPrice = (bestBid + bestAsk) / 2;
  const levels = input.side === "buy" ? asks : bids;

  let remainingSize = hasSize ? input.size! : Infinity;
  let remainingNotional = hasNotional ? input.notionalUsd! : Infinity;
  let filledSize = 0;
  let filledNotional = 0;
  const fills: FillLevel[] = [];
  let visibleDepthSize = 0;
  let visibleDepthNotional = 0;

  for (const level of levels) {
    const px = Number(level.px);
    const sz = Number(level.sz);
    if (!(px > 0) || !(sz > 0)) continue;
    visibleDepthSize += sz;
    visibleDepthNotional += px * sz;

    let take = sz;
    if (hasSize) take = Math.min(take, remainingSize);
    if (hasNotional) take = Math.min(take, remainingNotional / px);
    if (take <= 0) break;

    const notional = take * px;
    fills.push({ px, size: take, notionalUsd: notional });
    filledSize += take;
    filledNotional += notional;
    if (hasSize) remainingSize -= take;
    if (hasNotional) remainingNotional -= notional;

    const done = hasSize ? remainingSize <= input.size! * 1e-12 : remainingNotional <= input.notionalUsd! * 1e-12;
    if (done) break;
  }

  if (filledSize <= 0) {
    throw new Error(`No visible liquidity on the ${input.side === "buy" ? "ask" : "bid"} side for ${input.coin}`);
  }

  const vwap = filledNotional / filledSize;
  const worst = fills[fills.length - 1].px;
  const fullyFilled = hasSize
    ? filledSize >= input.size! * (1 - 1e-9)
    : filledNotional >= input.notionalUsd! * (1 - 1e-9);

  const direction = input.side === "buy" ? 1 : -1;
  const touch = input.side === "buy" ? bestAsk : bestBid;
  const slippageBps = (direction * (vwap - midPrice) / midPrice) * 10_000;
  const impactBps = (direction * (vwap - touch) / touch) * 10_000;

  return {
    coin: input.coin,
    side: input.side,
    requestedSize: hasSize ? input.size! : null,
    requestedNotionalUsd: hasNotional ? input.notionalUsd! : null,
    filledSize: round(filledSize, 8),
    filledNotionalUsd: round(filledNotional, 2),
    fullyFilled,
    unfilledSize: hasSize && !fullyFilled ? round(Math.max(0, input.size! - filledSize), 8) : hasSize ? 0 : null,
    unfilledNotionalUsd: hasNotional && !fullyFilled ? round(Math.max(0, input.notionalUsd! - filledNotional), 2) : hasNotional ? 0 : null,
    bestBid,
    bestAsk,
    midPrice: round(midPrice, 8),
    spreadBps: round(((bestAsk - bestBid) / midPrice) * 10_000, 3),
    vwapFillPrice: round(vwap, 8),
    worstFillPrice: worst,
    estimatedSlippageBps: round(slippageBps, 3),
    priceImpactBps: round(impactBps, 3),
    levelsWalked: fills.length,
    fills: fills.map(f => ({ px: f.px, size: round(f.size, 8), notionalUsd: round(f.notionalUsd, 2) })),
    estimatedTakerFeeUsd: round(filledNotional * BASE_TAKER_FEE_RATE, 4),
    estimatedMakerFeeUsd: round(filledNotional * BASE_MAKER_FEE_RATE, 4),
    feeBasis: "Hyperliquid base tier perpetual fees: taker 0.045%, maker 0.015%",
    visibleDepthSize: round(visibleDepthSize, 8),
    visibleDepthNotionalUsd: round(visibleDepthNotional, 2)
  };
}

export interface FundingMarketInput {
  coin: string;
  isDelisted?: boolean;
  funding?: string;
  markPx?: string;
  openInterest?: string;
  dayNtlVlm?: string;
  premium?: string | null;
}

export interface FundingRow {
  coin: string;
  fundingRateHourly: number;
  fundingRateHourlyPct: number;
  fundingRateAnnualisedPct: number;
  markPx: number;
  openInterest: number;
  openInterestUsd: number;
  dayNotionalVolumeUsd: number;
  premium: number | null;
  carrySide: "short receives funding" | "long receives funding";
}

export interface TopFundingOptions {
  limit?: number;
  minDayNotionalVolumeUsd?: number;
  minOpenInterestUsd?: number;
}

export function toFundingRow(m: FundingMarketInput): FundingRow | null {
  if (m.isDelisted) return null;
  const funding = Number(m.funding);
  const markPx = Number(m.markPx);
  if (m.funding === undefined || !Number.isFinite(funding) || !Number.isFinite(markPx)) return null;
  const openInterest = Number(m.openInterest ?? 0);
  return {
    coin: m.coin,
    fundingRateHourly: funding,
    fundingRateHourlyPct: round(funding * 100, 6),
    fundingRateAnnualisedPct: round(funding * 24 * 365 * 100, 3),
    markPx,
    openInterest,
    openInterestUsd: round(openInterest * markPx, 2),
    dayNotionalVolumeUsd: round(Number(m.dayNtlVlm ?? 0), 2),
    premium: m.premium === null || m.premium === undefined ? null : Number(m.premium),
    carrySide: funding >= 0 ? "short receives funding" : "long receives funding"
  };
}

/**
 * Ranks perpetual markets by current hourly funding: highest positive rates
 * first (shorts receive) and most negative rates first (longs receive).
 */
export function rankFundingRates(markets: FundingMarketInput[], options: TopFundingOptions = {}) {
  const limit = options.limit ?? 10;
  const minVol = options.minDayNotionalVolumeUsd ?? 0;
  const minOi = options.minOpenInterestUsd ?? 0;
  const rows = markets
    .map(toFundingRow)
    .filter((r): r is FundingRow => r !== null)
    .filter(r => r.dayNotionalVolumeUsd >= minVol && r.openInterestUsd >= minOi);

  const highestPositive = rows
    .filter(r => r.fundingRateHourly > 0)
    .sort((a, b) => b.fundingRateHourly - a.fundingRateHourly)
    .slice(0, limit);
  const mostNegative = rows
    .filter(r => r.fundingRateHourly < 0)
    .sort((a, b) => a.fundingRateHourly - b.fundingRateHourly)
    .slice(0, limit);

  return { marketsScreened: rows.length, highestPositive, mostNegative };
}

export interface ImbalanceInput {
  depth?: number;
  bandBps?: number;
}

/**
 * Summarises resting bid and ask liquidity, level by level and within an
 * optional price band around the mid, and computes the book imbalance ratio.
 */
export function orderBookImbalance(
  book: { coin: string; levels: [BookLevel[], BookLevel[]]; time: number },
  input: ImbalanceInput = {}
) {
  const depth = input.depth ?? 10;
  const [allBids, allAsks] = book.levels;
  if (!allBids.length || !allAsks.length) {
    throw new Error(`Order book for ${book.coin} has an empty side`);
  }
  const bestBid = Number(allBids[0].px);
  const bestAsk = Number(allAsks[0].px);
  const midPrice = (bestBid + bestAsk) / 2;

  const sum = (levels: BookLevel[]) => {
    let size = 0;
    let notional = 0;
    let orders = 0;
    for (const l of levels) {
      const px = Number(l.px);
      const sz = Number(l.sz);
      size += sz;
      notional += px * sz;
      orders += l.n ?? 0;
    }
    return { levels: levels.length, size: round(size, 8), notionalUsd: round(notional, 2), orders };
  };

  const bids = allBids.slice(0, depth);
  const asks = allAsks.slice(0, depth);
  const bidTop = sum(bids);
  const askTop = sum(asks);
  const total = bidTop.notionalUsd + askTop.notionalUsd;
  const imbalance = total > 0 ? (bidTop.notionalUsd - askTop.notionalUsd) / total : 0;

  let band: Record<string, unknown> | undefined;
  if (input.bandBps !== undefined) {
    const low = midPrice * (1 - input.bandBps / 10_000);
    const high = midPrice * (1 + input.bandBps / 10_000);
    const bidBand = sum(allBids.filter(l => Number(l.px) >= low));
    const askBand = sum(allAsks.filter(l => Number(l.px) <= high));
    const bandTotal = bidBand.notionalUsd + askBand.notionalUsd;
    band = {
      bandBps: input.bandBps,
      lowerPrice: round(low, 8),
      upperPrice: round(high, 8),
      bids: bidBand,
      asks: askBand,
      imbalance: bandTotal > 0 ? round((bidBand.notionalUsd - askBand.notionalUsd) / bandTotal, 4) : 0
    };
  }

  const pressure = imbalance > 0.1 ? "bid heavy" : imbalance < -0.1 ? "ask heavy" : "balanced";

  return {
    coin: book.coin,
    time: book.time,
    depth,
    bestBid,
    bestAsk,
    midPrice: round(midPrice, 8),
    spread: round(bestAsk - bestBid, 8),
    spreadBps: round(((bestAsk - bestBid) / midPrice) * 10_000, 3),
    bids: bidTop,
    asks: askTop,
    imbalance: round(imbalance, 4),
    bidSharePct: total > 0 ? round((bidTop.notionalUsd / total) * 100, 2) : 0,
    pressure,
    ...(band ? { band } : {})
  };
}
