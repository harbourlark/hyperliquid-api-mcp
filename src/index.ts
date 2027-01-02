#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RestClient, type GetCandlesRequest } from "@siebly/hyperliquid-api";
import {
  COIN_HINT,
  MarketDirectory,
  delistedMessage,
  formatError,
  isEmptyBook,
  type ResolvedCoin
} from "./symbols.js";
import { z } from "zod";
import { estimateSlippage, rankFundingRates, orderBookImbalance } from "./analytics.js";
import { fetchFundingHistory } from "./funding.js";
import { getVolumeProfiles } from "./volume-profile.js";
import { getFibonacci } from "./fibonacci.js";
import { getRsiDivergence } from "./rsi-divergence.js";
import { getGoldenCross } from "./golden-cross.js";
import { EVENT_TYPES, getMarketStructure } from "./market-structure.js";
import { getAdx } from "./adx.js";
import { getMacd } from "./macd.js";
import { getSupportResistance } from "./support-resistance.js";
import { getOrderBlocks } from "./order-blocks.js";
import { getFairValueGaps } from "./fair-value-gaps.js";
import { getHeadAndShoulders } from "./head-and-shoulders.js";
import { getTrendLines } from "./trend-lines.js";
import { getTradingCapacity } from "./trading-capacity.js";
import { compareCandles } from "./candle-comparison.js";
import { getTechnicalIndicators } from "./indicators.js";
import { LIVE_CHANNELS, watchLiveMarkets } from "./live-markets.js";
import { listValidators } from "./validators.js";
import { inspectAccountAccess } from "./account-access.js";
import { searchMarkets } from "./market-search.js";
import { inspectPerpDexs } from "./perp-dexs.js";
import { analysePositionRisk } from "./position-risk.js";
import { ACCOUNT_CHANNELS, watchLiveAccounts } from "./live-accounts.js";
import { ROUNDING_MODES, getMarketSpecifications } from "./market-specifications.js";
import { lending, orderDetails, orderHistory, tokenDetails } from "./orders-tokens.js";
import { inspectPredictionMarket, listPredictionMarkets, predictionAccount, twapHistory } from "./predictions.js";
import { inspectHoldings, inspectVault, listSpotMarkets, listSubaccounts } from "./holdings.js";
import {
  LEDGER_TYPES,
  PORTFOLIO_PERIODS,
  fetchAccountHistory,
  resolveHistoryWindow,
  summarisePortfolio
} from "./account-history.js";

const isTestnet = process.env.HYPERLIQUID_TESTNET === "true" || process.argv.includes("--testnet");
const client = new RestClient({ testnet: isTestnet });

const CANDLE_INTERVALS = [
  "1m", "3m", "5m", "15m", "30m",
  "1h", "2h", "4h", "8h", "12h",
  "1d", "3d", "1w", "1M"
] as const satisfies readonly GetCandlesRequest["interval"][];

const evmAddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, "Expected a 42-character 0x EVM address");

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }]
  };
}

const directory = new MarketDirectory(client);

function errorResult(error: unknown, prefix = "Hyperliquid request failed") {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `${prefix}: ${formatError(error)}` }]
  };
}

/** Resolves a coin through the SDK resolveAsset() helper and rejects delisted perpetuals with a readable message. */
async function resolveLiveCoin(coin: string): Promise<ResolvedCoin> {
  const resolved = await directory.resolveCoin(coin);
  if (resolved.isDelisted) throw new Error(delistedMessage(resolved.coin));
  return resolved;
}

interface FilterMatch {
  /** Response keys that matched. */
  keys: Set<string>;
  unmatched: string[];
  notes: string[];
}

/**
 * Resolves coins filters through resolveAsset(), so spot pair names such as
 * HYPE/USDC match their @index key. With a HIP-3 dex, a bare ticker such as AAPL
 * matches dex:AAPL. Without a dex, a bare HIP-3 ticker is reported with the full names.
 */
async function matchCoinFilter(requested: string[], keys: string[], dex?: string): Promise<FilterMatch> {
  const keySet = new Set(keys);
  const upperKeys = new Map(keys.map(k => [k.toUpperCase(), k]));
  const matched = new Set<string>();
  const unmatched: string[] = [];
  const notes: string[] = [];
  for (const raw of requested) {
    const wanted = raw.trim();
    let resolved: ResolvedCoin | undefined;
    try {
      resolved = await directory.resolveCoin(wanted);
    } catch {
      resolved = undefined;
    }
    if (resolved && keySet.has(resolved.coin)) {
      matched.add(resolved.coin);
      continue;
    }
    const direct = upperKeys.get(wanted.toUpperCase());
    if (direct) {
      matched.add(direct);
      continue;
    }
    if (dex) {
      const prefixed = upperKeys.get(`${dex}:${wanted}`.toUpperCase());
      if (prefixed) {
        matched.add(prefixed);
        continue;
      }
    }
    unmatched.push(raw);
    if (!resolved && !dex && !wanted.includes(":")) {
      const hip3 = await directory.hip3MarketsForTicker(wanted);
      if (hip3.length > 0) notes.push(`"${raw}" is a HIP-3 ticker; use ${hip3.join(" or ")}.`);
    }
  }
  return { keys: matched, unmatched, notes };
}

function unmatchedFields(match: FilterMatch): Record<string, unknown> {
  if (match.unmatched.length === 0) return {};
  return {
    unmatchedCoins: match.unmatched,
    hint: [COIN_HINT, ...match.notes].join(" ")
  };
}

interface PerpRow {
  coin: string;
  dex: string | null;
  isDelisted: boolean;
  maxLeverage: number;
  szDecimals: number;
  markPx: string | undefined;
  oraclePx: string | undefined;
  midPx: string | null | undefined;
  funding: string | undefined;
  openInterest: string | undefined;
  dayNtlVlm: string | undefined;
  premium: string | null | undefined;
}

/** Loads perpetual metadata and contexts for one DEX, or for the default DEX plus every HIP-3 DEX. */
async function loadPerpRows(dex: string | undefined): Promise<{ rows: PerpRow[]; dexes: string[] }> {
  const dexes = dex ? [dex] : [undefined, ...(await directory.hip3DexNames())] as (string | undefined)[];
  const loaded = await Promise.all(dexes.map(async d => {
    const [meta, contexts] = await client.getPerpAssetContexts(d ? { dex: d } : undefined);
    return meta.universe.map((asset, i): PerpRow => ({
      coin: asset.name,
      dex: d ?? null,
      isDelisted: asset.isDelisted === true,
      maxLeverage: asset.maxLeverage,
      szDecimals: asset.szDecimals,
      markPx: contexts[i]?.markPx,
      oraclePx: contexts[i]?.oraclePx,
      midPx: contexts[i]?.midPx,
      funding: contexts[i]?.funding,
      openInterest: contexts[i]?.openInterest,
      dayNtlVlm: contexts[i]?.dayNtlVlm,
      premium: contexts[i]?.premium
    }));
  }));
  return { rows: loaded.flat(), dexes: dexes.map(d => d ?? "default") };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const server = new McpServer({
  name: "hyperliquid-api-mcp",
  version: "1.1.0"
});

server.tool(
  "get_all_mids",
  "Get live mid prices for Hyperliquid markets. Without dex, the response covers the default perpetual markets, spot pairs, outcome markets and every HIP-3 perp DEX. Pass optional coins to filter the response; spot pair names such as HYPE/USDC and HIP-3 names such as xyz:NVDA are resolved.",
  {
    coins: z.array(z.string().min(1)).optional().describe("Optional list of coin symbols, e.g. ['BTC', 'HYPE/USDC', 'xyz:NVDA']"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name to return only that DEX; omit to cover the default perp, spot and outcome markets plus every HIP-3 DEX")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coins, dex }) => {
    try {
      const canonicalDex = await directory.canonicalDex(dex);
      let mids: Record<string, string>;
      if (canonicalDex) {
        mids = await client.getAllMids({ dex: canonicalDex });
      } else {
        const dexNames = await directory.hip3DexNames();
        const parts = await Promise.all([
          client.getAllMids(),
          ...dexNames.map(d => client.getAllMids({ dex: d }))
        ]);
        mids = Object.assign({}, ...parts) as Record<string, string>;
      }
      if (coins && coins.length > 0) {
        const match = await matchCoinFilter(coins, Object.keys(mids), canonicalDex);
        const filtered: Record<string, string> = {};
        for (const [k, v] of Object.entries(mids)) {
          if (match.keys.has(k)) filtered[k] = v;
        }
        return jsonResult({
          network: isTestnet ? "testnet" : "mainnet",
          dex: canonicalDex ?? null,
          mids: filtered,
          ...unmatchedFields(match)
        });
      }
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        dex: canonicalDex ?? null,
        ...(canonicalDex ? {} : { hip3Dexes: await directory.hip3DexNames() }),
        count: Object.keys(mids).length,
        mids
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_order_book",
  "Get a live L2 order book snapshot (up to 20 levels per side) for a Hyperliquid coin: perpetuals, spot pairs (PURR/USDC, HYPE/USDC or @index) and HIP-3 markets (xyz:NVDA). Letter case is ignored.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, HYPE/USDC, @107, xyz:NVDA"),
    depth: z.number().int().min(1).max(20).optional().describe("Max levels per side to return (default 10)"),
    nSigFigs: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional().describe("Optional price aggregation significant figures")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, depth = 10, nSigFigs }) => {
    try {
      const resolved = await resolveLiveCoin(coin);
      const book = await client.getOrderBook({ coin: resolved.coin, nSigFigs });
      if (!book) {
        return errorResult(new Error(`No order book returned for "${resolved.coin}".`));
      }
      const [bids, asks] = book.levels;
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        coin: book.coin,
        market: resolved.kind,
        ...(resolved.dex ? { dex: resolved.dex } : {}),
        time: book.time,
        ...(isEmptyBook(book) ? { note: "The book has no resting bids or asks on either side." } : {}),
        bids: bids.slice(0, depth),
        asks: asks.slice(0, depth)
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_perp_market_summary",
  "Get Hyperliquid perpetual market metadata and live contexts (mark price, oracle price, funding rate, open interest, 24h volume). Without dex, markets from the default perpetual DEX and every HIP-3 DEX are ranked together, so HIP-3 coins such as xyz:NVDA can be requested directly.",
  {
    coins: z.array(z.string().min(1)).optional().describe("Optional coin filter, e.g. ['BTC', 'ETH', 'xyz:NVDA']"),
    limit: z.number().int().min(1).max(100).optional().describe("Max markets to return sorted by 24h volume (default 20)"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name to return only that DEX; omit to cover the default DEX and every HIP-3 DEX")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coins, limit = 20, dex }) => {
    try {
      const canonicalDex = await directory.canonicalDex(dex);
      const { rows: allRows, dexes } = await loadPerpRows(canonicalDex);
      const wanted = coins && coins.length > 0 ? coins : null;
      const match = wanted ? await matchCoinFilter(wanted, allRows.map(r => r.coin), canonicalDex) : null;
      const rows = allRows
        .filter(row => (match ? match.keys.has(row.coin) : !row.isDelisted))
        .sort((a, b) => Number(b.dayNtlVlm ?? 0) - Number(a.dayNtlVlm ?? 0))
        .slice(0, match ? undefined : limit)
        .map(({ premium: _premium, isDelisted, ...row }) => ({ ...row, ...(isDelisted ? { isDelisted } : {}) }));

      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        dex: canonicalDex ?? null,
        dexes,
        count: rows.length,
        marketsAvailable: allRows.filter(r => !r.isDelisted).length,
        markets: rows,
        ...(match ? unmatchedFields(match) : {})
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_funding_history",
  "Get historical hourly funding rates for a Hyperliquid perpetual market, including HIP-3 markets such as xyz:NVDA. Automatically fetches every page in the requested window, up to 30 days.",
  {
    coin: z.string().min(1).describe("Perpetual coin symbol, e.g. BTC, ETH, HYPE, xyz:NVDA"),
    hours: z.number().int().min(1).max(720).optional().describe("Lookback window in hours (default 24)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, hours = 24 }) => {
    try {
      const endTime = Date.now();
      const startTime = endTime - hours * 3_600_000;
      const resolved = await directory.resolveCoin(coin);
      if (resolved.kind === "spot") {
        throw new Error(`"${coin}" is a spot pair (${resolved.coin}). Funding history is only available for perpetual markets.`);
      }
      if (resolved.kind === "outcome") {
        throw new Error(`"${coin}" is an outcome market (${resolved.coin}). Funding history is only available for perpetual markets.`);
      }
      const history = await fetchFundingHistory(client, { coin: resolved.coin, startTime, endTime });
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        coin: resolved.coin,
        market: resolved.kind,
        ...(resolved.isDelisted ? { isDelisted: true } : {}),
        count: history.length,
        history
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_predicted_fundings",
  "Get predicted funding rates across venues from Hyperliquid's predictedFundings endpoint.",
  {
    coins: z.array(z.string().min(1)).optional().describe("Optional coin filter, e.g. ['BTC', 'ETH', 'SOL']")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coins }) => {
    try {
      const predicted = await client.getPredictedFundingRates();
      const wanted = coins && coins.length > 0 ? coins : null;
      const match = wanted ? await matchCoinFilter(wanted, predicted.map(([coin]) => coin)) : null;
      const filtered = match
        ? predicted.filter(([coin]) => match.keys.has(coin))
        : predicted.slice(0, 25);
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        count: filtered.length,
        predicted: filtered,
        ...(match ? unmatchedFields(match) : {})
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_candles",
  "Get OHLCV candle snapshots for a Hyperliquid market: perpetuals, spot pairs (PURR/USDC, HYPE/USDC or @index) and HIP-3 markets (xyz:NVDA).",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, HYPE/USDC, xyz:NVDA"),
    interval: z.enum(CANDLE_INTERVALS).describe("Candle interval, e.g. 5m, 15m, 1h, 4h, 1d"),
    hours: z.number().int().min(1).max(2160).optional().describe("Lookback window in hours (default 24)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, interval, hours = 24 }) => {
    try {
      const endTime = Date.now();
      const startTime = endTime - hours * 3_600_000;
      const resolved = await resolveLiveCoin(coin);
      const candles = await client.getCandles({ coin: resolved.coin, interval, startTime, endTime });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", coin: resolved.coin, market: resolved.kind, interval, count: candles.length, candles });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_recent_trades",
  "Get recent public trades for a Hyperliquid market: perpetuals, spot pairs (PURR/USDC, HYPE/USDC or @index) and HIP-3 markets (xyz:NVDA).",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, HYPE/USDC, xyz:NVDA"),
    limit: z.number().int().min(1).max(100).optional().describe("Max trades to return (default 20)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, limit = 20 }) => {
    try {
      const resolved = await resolveLiveCoin(coin);
      const trades = await client.getRecentTrades({ coin: resolved.coin });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", coin: resolved.coin, market: resolved.kind, count: Math.min(trades.length, limit), trades: trades.slice(0, limit) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_account_summary",
  "Get public Hyperliquid perpetual positions, margin summary, and spot balances for any 0x EVM address. Without dex, positions on every HIP-3 perp DEX are included alongside the default perpetual account.",
  {
    user: evmAddressSchema.describe("Public 0x EVM wallet address"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name to read only that DEX; omit to include the default perpetual account and every HIP-3 DEX")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, dex }) => {
    try {
      const canonicalDex = await directory.canonicalDex(dex);
      if (canonicalDex) {
        const [perpSummary, spotBalances] = await Promise.all([
          client.getPerpAccountSummary({ user, dex: canonicalDex }),
          client.getSpotBalances({ user })
        ]);
        return jsonResult({ network: isTestnet ? "testnet" : "mainnet", user, dex: canonicalDex, perpSummary, spotBalances });
      }
      const dexNames = await directory.hip3DexNames();
      const [perpSummary, spotBalances, hip3Summaries] = await Promise.all([
        client.getPerpAccountSummary({ user }),
        client.getSpotBalances({ user }),
        Promise.all(dexNames.map(async d => ({ dex: d, summary: await client.getPerpAccountSummary({ user, dex: d }) })))
      ]);
      const hip3Positions = hip3Summaries.flatMap(({ dex: d, summary }) =>
        summary.assetPositions.map(p => ({ dex: d, ...p }))
      );
      const hip3Accounts = hip3Summaries
        .filter(({ summary }) => summary.assetPositions.length > 0 || Number(summary.marginSummary.accountValue) !== 0)
        .map(({ dex: d, summary }) => ({
          dex: d,
          accountValue: summary.marginSummary.accountValue,
          totalNtlPos: summary.marginSummary.totalNtlPos,
          totalMarginUsed: summary.marginSummary.totalMarginUsed,
          withdrawable: summary.withdrawable,
          positions: summary.assetPositions.length
        }));
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        user,
        dex: null,
        perpSummary,
        hip3: {
          dexesChecked: dexNames,
          positionCount: hip3Positions.length,
          accounts: hip3Accounts,
          positions: hip3Positions
        },
        spotBalances
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_open_orders",
  "Get currently open Hyperliquid orders for a public 0x EVM address. Without dex, open orders on every HIP-3 perp DEX are included.",
  {
    user: evmAddressSchema.describe("Public 0x EVM wallet address"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name to read only that DEX; omit to include the default markets and every HIP-3 DEX")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, dex }) => {
    try {
      const canonicalDex = await directory.canonicalDex(dex);
      if (canonicalDex) {
        const orders = await client.getOpenOrders({ user, dex: canonicalDex });
        return jsonResult({ network: isTestnet ? "testnet" : "mainnet", user, dex: canonicalDex, count: orders.length, orders });
      }
      const dexNames = await directory.hip3DexNames();
      const [base, ...hip3] = await Promise.all([
        client.getOpenOrders({ user }),
        ...dexNames.map(d => client.getOpenOrders({ user, dex: d }))
      ]);
      const orders = [...base, ...hip3.flat()];
      const byDex: Record<string, number> = { default: base.length };
      dexNames.forEach((d, i) => {
        if (hip3[i].length > 0) byDex[d] = hip3[i].length;
      });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", user, dex: null, count: orders.length, countByDex: byDex, orders });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_user_fills",
  "Get recent Hyperliquid trade fills for a public 0x EVM address.",
  {
    user: evmAddressSchema.describe("Public 0x EVM wallet address"),
    limit: z.number().int().min(1).max(100).optional().describe("Max fills to return (default 25)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, limit = 25 }) => {
    try {
      const fills = await client.getUserFills({ user });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", user, count: Math.min(fills.length, limit), fills: fills.slice(0, limit) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_portfolio",
  "Get historical Hyperliquid portfolio value, profit and loss, and trading volume for a public 0x EVM address or vault. Without period, returns a compact summary of the day, week, month and all-time periods for the whole account and for perpetuals only. With period, also returns sampled history.",
  {
    user: evmAddressSchema.describe("Public 0x EVM wallet or vault address"),
    period: z.enum(PORTFOLIO_PERIODS).optional().describe("Optional single period. Periods starting with perp cover perpetual trading only"),
    maxPoints: z.union([z.literal(0), z.number().int().min(2).max(100)]).optional().describe("Evenly sampled history points per period, including the first and last. 0 omits history. Default 0 without period, 20 with period")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, period, maxPoints }) => {
    try {
      const portfolio = await client.getPortfolio({ user });
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        user,
        periods: summarisePortfolio(portfolio, { period, maxPoints })
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_account_history",
  "Get paginated historical Hyperliquid account activity for a public 0x EVM address: trade fills, funding payments received and paid, or ledger events such as deposits, withdrawals, transfers, liquidations and vault movements. Summaries cover every matching retrieved entry, even when only some entries are displayed. Defaults to the last 7 days.",
  {
    user: evmAddressSchema.describe("Public 0x EVM wallet or vault address"),
    kind: z.enum(["fills", "funding", "ledger"]).describe("fills: trade fills; funding: funding payments for this account; ledger: deposits, withdrawals, transfers, liquidations and other non-funding events"),
    days: z.number().int().min(1).max(365).optional().describe("Lookback in days before end (default 7). Do not combine with start"),
    start: z.string().min(1).optional().describe("Inclusive start: UTC date (2026-12-01, meaning 00:00 UTC) or timestamp with time zone (2026-12-01T09:30:00Z)"),
    end: z.string().min(1).optional().describe("Inclusive end in the same formats as start (default now). A date means 00:00 UTC on that date"),
    coin: z.string().min(1).optional().describe("Optional coin filter for fills or funding, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    ledgerTypes: z.array(z.enum(LEDGER_TYPES)).min(1).optional().describe("Optional ledger event types, e.g. ['deposit', 'withdraw', 'liquidation']. Only with kind ledger"),
    limit: z.number().int().min(0).max(100).optional().describe("Max entries to display, newest first (default 20). Use 0 for the summary only"),
    offset: z.number().int().min(0).optional().describe("Number of matching entries to skip when displaying (default 0). Use nextOffset from a previous response")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, kind, days, start, end, coin, ledgerTypes, limit = 20, offset = 0 }) => {
    try {
      const window = resolveHistoryWindow({ days, start, end });
      if (kind === "ledger" && coin !== undefined) {
        throw new Error("coin applies only to fills and funding. Use ledgerTypes to filter ledger entries.");
      }
      const resolved = coin !== undefined ? await directory.resolveCoin(coin) : undefined;
      const history = await fetchAccountHistory(client, {
        user,
        kind,
        ...window,
        coin: resolved?.coin,
        ledgerTypes,
        limit,
        offset
      });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", user, ...history });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "estimate_order_slippage",
  "Estimate the average fill price and slippage of a market order by walking the live Hyperliquid L2 order book for a coin, side, and size (coin units) or USD notional. Works for perpetuals, spot pairs and HIP-3 markets. Returns VWAP fill price, best bid and ask, spread in bps, estimated slippage versus mid in bps, price impact versus the touch, levels walked, and estimated maker and taker fees at base tier. Read-only: no order is placed.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, SOL, HYPE/USDC, xyz:NVDA"),
    side: z.enum(["buy", "sell"]).describe("buy walks the asks, sell walks the bids"),
    size: z.number().positive().optional().describe("Order size in coin units. Provide either size or notionalUsd"),
    notionalUsd: z.number().positive().optional().describe("Order size in USD notional. Provide either size or notionalUsd"),
    nSigFigs: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional().describe("Optional price aggregation significant figures")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, side, size, notionalUsd, nSigFigs }) => {
    try {
      if ((size === undefined) === (notionalUsd === undefined)) {
        return errorResult(new Error("Provide exactly one of size or notionalUsd"), "Invalid input");
      }
      const resolved = await resolveLiveCoin(coin);
      const book = await client.getOrderBook({ coin: resolved.coin, nSigFigs });
      if (!book || isEmptyBook(book)) {
        return errorResult(new Error(`The order book for "${resolved.coin}" has no resting bids or asks, so slippage cannot be estimated.`));
      }
      const estimate = estimateSlippage(book, { coin: book.coin, side, size, notionalUsd });
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        market: resolved.kind,
        time: book.time,
        ...estimate,
        note: "Hyperliquid L2 snapshots return up to 20 levels per side, so very large orders may exceed visible depth."
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_top_funding_rates",
  "Screen live Hyperliquid perpetual markets by current funding rate. Without dex, the default perpetual DEX and every HIP-3 DEX are screened together. Returns the highest positive hourly and annualised funding rates (shorts receive funding) and the most negative rates (longs receive funding), with mark price, open interest, and 24h notional volume, for carry and funding rate screening.",
  {
    limit: z.number().int().min(1).max(50).optional().describe("Max markets per list (default 10)"),
    minDayNotionalVolumeUsd: z.number().min(0).optional().describe("Skip markets below this 24h notional volume in USD (default 0)"),
    minOpenInterestUsd: z.number().min(0).optional().describe("Skip markets below this open interest in USD (default 0)"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name to screen only that DEX; omit to screen the default DEX and every HIP-3 DEX")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ limit = 10, minDayNotionalVolumeUsd = 0, minOpenInterestUsd = 0, dex }) => {
    try {
      const canonicalDex = await directory.canonicalDex(dex);
      const { rows, dexes } = await loadPerpRows(canonicalDex);
      const markets = rows.map(row => ({
        coin: row.coin,
        isDelisted: row.isDelisted,
        funding: row.funding,
        markPx: row.markPx,
        openInterest: row.openInterest,
        dayNtlVlm: row.dayNtlVlm,
        premium: row.premium ?? undefined
      }));
      const ranked = rankFundingRates(markets, { limit, minDayNotionalVolumeUsd, minOpenInterestUsd });
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        dex: canonicalDex ?? null,
        dexes,
        filters: { limit, minDayNotionalVolumeUsd, minOpenInterestUsd },
        annualisation: "hourly rate x 24 x 365",
        ...ranked
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_order_book_imbalance",
  "Measure resting bid versus ask liquidity on the live Hyperliquid L2 order book for a coin, including spot pairs and HIP-3 markets. Returns bid and ask depth in coin units and USD, the imbalance ratio from -1 (ask heavy) to 1 (bid heavy), spread in bps, and an optional imbalance within a price band around the mid.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, SOL, HYPE/USDC, xyz:NVDA"),
    depth: z.number().int().min(1).max(20).optional().describe("Levels per side to include (default 10)"),
    bandBps: z.number().positive().max(1000).optional().describe("Optional price band around the mid in bps for a second imbalance reading"),
    nSigFigs: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional().describe("Optional price aggregation significant figures")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, depth = 10, bandBps, nSigFigs }) => {
    try {
      const resolved = await resolveLiveCoin(coin);
      const book = await client.getOrderBook({ coin: resolved.coin, nSigFigs });
      if (!book || isEmptyBook(book)) {
        return errorResult(new Error(`The order book for "${resolved.coin}" has no resting bids or asks, so imbalance cannot be measured.`));
      }
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        market: resolved.kind,
        ...orderBookImbalance(book, { depth, bandBps })
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_spot_markets",
  "List Hyperliquid Spot markets with readable pair names, token IDs, size precision, live prices, price changes, daily volume and circulating supply. Filter by token name, coin identifier, token ID or quote token. Sorted by daily quoted volume and paginated.",
  {
    search: z.string().min(1).max(100).optional().describe("Token or pair name, coin identifier such as @107, or token ID"),
    quote: z.string().min(1).max(30).optional().describe("Quote token filter, e.g. USDC"),
    limit: z.number().int().min(1).max(100).optional().describe("Maximum markets to return (default 20)"),
    offset: z.number().int().min(0).optional().describe("Number of matching markets to skip (default 0)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ search, quote, limit = 20, offset = 0 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await listSpotMarkets(client, { search, quote, limit, offset }) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_vault_details",
  "Inspect a public Hyperliquid vault: description, leader, deposit status, largest reported followers, default perpetual DEX positions and latest portfolio values for each period. Optionally include one user's follower state.",
  {
    vaultAddress: evmAddressSchema.describe("Public 0x address of the vault"),
    user: evmAddressSchema.optional().describe("Optional public 0x address of a vault depositor"),
    followersLimit: z.number().int().min(0).max(50).optional().describe("Maximum followers to return (default 5)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ vaultAddress, user, followersLimit = 5 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await inspectVault(client, vaultAddress, user, followersLimit) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_vaults_and_staking",
  "Get a public Hyperliquid account's vault deposits, vaults it leads, HYPE staking summary, validator delegations, and recent staking rewards and history.",
  {
    user: evmAddressSchema.describe("Public 0x account address"),
    limit: z.number().int().min(0).max(100).optional().describe("Maximum entries in each returned list (default 10)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, limit = 10 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await inspectHoldings(client, user, limit) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_subaccounts",
  "List a public Hyperliquid account's subaccounts with their Spot balances and perpetual positions on every DEX. Balances are reported separately for each subaccount.",
  {
    user: evmAddressSchema.describe("Public 0x address of the master account"),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum subaccounts to return (default 10)"),
    offset: z.number().int().min(0).optional().describe("Number of subaccounts to skip (default 0)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, limit = 10, offset = 0 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await listSubaccounts(client, user, limit, offset) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

const outcomeSchema = z.number().int().min(0);
const predictionLimit = z.number().int().min(1).max(50).optional();

server.tool(
  "get_prediction_markets",
  "Search active Hyperliquid HIP-4 prediction markets and outcome contracts. Returns both sides, their prices and coin identifiers, and the parent question for multi-outcome markets. Paginated.",
  {
    search: z.string().min(1).max(100).optional().describe("Words to match in the market or question name or description, e.g. BTC"),
    venue: z.string().min(1).max(50).optional().describe("Optional venue name; responses list available venues"),
    question: outcomeSchema.optional().describe("Optional parent question ID"),
    limit: predictionLimit.describe("Maximum markets to return (default 20)"),
    offset: z.number().int().min(0).optional().describe("Number of matching markets to skip (default 0)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ search, venue, question, limit = 20, offset = 0 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await listPredictionMarkets(client, { search, venue, question, limit, offset }) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_prediction_market_details",
  "Inspect one Hyperliquid HIP-4 prediction market: live order book and recent trades for the first side, related outcomes in the same question, or settlement payouts if the market has settled.",
  {
    outcome: outcomeSchema.describe("Outcome ID returned by get_prediction_markets"),
    depth: z.number().int().min(1).max(20).optional().describe("Order book levels per side (default 5)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ outcome, depth = 5 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await inspectPredictionMarket(client, outcome, depth) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_prediction_market_account",
  "Get a public Hyperliquid account's prediction market holdings, their current or settled values, mergeable pairs of opposite sides, and open prediction market orders.",
  {
    user: evmAddressSchema.describe("Public 0x account address"),
    limit: predictionLimit.describe("Maximum holdings to return (default 20)"),
    offset: z.number().int().min(0).optional().describe("Number of holdings to skip (default 0)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, limit = 20, offset = 0 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await predictionAccount(client, user, limit, offset) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_twap_history",
  "Get a public Hyperliquid account's time-weighted average price (TWAP) orders: latest status, execution progress, average execution price and recent slice fills.",
  {
    user: evmAddressSchema.describe("Public 0x account address"),
    coin: z.string().min(1).optional().describe("Optional market filter, e.g. BTC, HYPE/USDC or xyz:NVDA"),
    limit: predictionLimit.describe("Maximum TWAP orders and recent fills to return (default 20)"),
    offset: z.number().int().min(0).optional().describe("Number of TWAP orders to skip (default 0)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, coin, limit = 20, offset = 0 }) => {
    try {
      const resolved = coin === undefined ? undefined : (await directory.resolveCoin(coin)).coin;
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await twapHistory(client, user, { coin: resolved, limit, offset }) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

const detailLimit = z.number().int().min(1).max(50).optional();

server.tool(
  "get_order_history",
  "Get a public Hyperliquid account's recent order history, including filled, cancelled and open orders. Returns the latest status of each order with market, status and side filters. Covers the latest 2,000 order status changes.",
  {
    user: evmAddressSchema.describe("Public 0x account address"),
    coin: z.string().min(1).optional().describe("Optional market filter, e.g. BTC, HYPE/USDC or xyz:NVDA"),
    status: z.string().min(1).optional().describe("Optional status filter, e.g. filled, canceled, open or triggered"),
    side: z.enum(["buy", "sell"]).optional().describe("Optional order side"),
    limit: detailLimit.describe("Maximum orders to return (default 20)"),
    offset: z.number().int().min(0).optional().describe("Number of orders to skip (default 0)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, coin, status, side, limit = 20, offset = 0 }) => {
    try {
      const resolved = coin === undefined ? undefined : (await directory.resolveCoin(coin)).coin;
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await orderHistory(client, user, { coin: resolved, status, side, limit, offset }) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_order_details",
  "Look up one Hyperliquid order for a public account by numeric order ID or client order ID. Returns the order, its current status and its recent fills with the average fill price.",
  {
    user: evmAddressSchema.describe("Public 0x account address"),
    orderId: z.union([
      z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      z.string().regex(/^([0-9]+|0x[0-9a-fA-F]{32})$/, "Expected a numeric order ID or a client order ID")
    ]).describe("Numeric order ID or client order ID (0x followed by 32 hex characters)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, orderId }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await orderDetails(client, user, orderId) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_token_details",
  "Get Hyperliquid Spot token details by token name, token ID or Spot pair: supply, market capitalisation, price change, deployer, HyperEVM contract, trading pairs and non-circulating balances.",
  {
    token: z.string().min(1).describe("Token name, token ID or Spot pair, e.g. HYPE, USDC or HYPE/USDC")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ token }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await tokenDetails(client, token) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_lending",
  "Get Hyperliquid lending reserves with supplied and borrowed amounts, yearly interest rates, utilisation and loan-to-value limits. Optionally include a public account's lending and borrowing positions, health and interest history.",
  {
    token: z.string().min(1).optional().describe("Optional token name or token ID, e.g. USDC or HYPE"),
    user: evmAddressSchema.optional().describe("Optional public 0x account address"),
    interestDays: z.number().int().min(0).max(30).optional().describe("Days of account interest history, 0 to omit (default 7)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ token, user, interestDays = 7 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await lending(client, { token, user, interestDays }) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "compare_candles",
  "Compare up to 10 Hyperliquid perpetual, Spot or HIP-3 markets using closed candles. Returns compact price change, volume, volatility and drawdown statistics, plus correlation of returns against the first successful market. A failed market does not discard the others.",
  {
    coins: z.array(z.string().min(1)).min(1).max(10).describe("Coin symbols, e.g. BTC, ETH, HYPE/USDC, xyz:NVDA. The first successful market is the benchmark."),
    interval: z.enum(["5m", "15m", "1h", "4h", "1d"]).optional().describe("Candle interval (default 1h)"),
    hours: z.number().int().min(1).max(2160).optional().describe("Lookback window in hours (default 24), with at most 1000 candles per market")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coins, interval = "1h", hours = 24 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await compareCandles(client, coins, resolveLiveCoin, interval, hours) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_validators",
  "List and compare public Hyperliquid validators by stake, uptime, predicted staking APR or commission. Filter by name, address or status. Optionally attach the staking delegations of a public account address. No API key or private key is required.",
  {
    search: z.string().min(1).max(100).optional().describe("Case-insensitive search by validator name, validator address or signing address"),
    user: evmAddressSchema.optional().describe("Optional public account address whose staking delegations should be included"),
    status: z.enum(["active", "inactive", "jailed", "all"]).optional().describe("Validator status filter (default active)"),
    period: z.enum(["day", "week", "month"]).optional().describe("Period for uptime and predicted APR statistics (default week)"),
    sort: z.enum(["stake", "uptime", "predictedApr", "commission"]).optional().describe("Sort order (default stake). Commission sorts lowest first; other options sort highest first."),
    maxCommissionPct: z.number().min(0).max(100).optional().describe("Maximum validator commission as a percentage, e.g. 5 for 5%"),
    limit: z.number().int().min(1).max(100).optional().describe("Maximum validators to return (default 20)"),
    offset: z.number().int().min(0).optional().describe("Pagination offset (default 0); use nextOffset from the previous response")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await listValidators(client, args) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_technical_indicators",
  "Calculate technical indicators from closed Hyperliquid candles for perpetual, Spot or HIP-3 markets across up to 5 timeframes. Returns SMA, EMA, RSI, MACD, Bollinger Bands, ATR and relative volume, with optional recent history. Indicators with insufficient data are null.",
  {
    coins: z.array(z.string().min(1)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Candle intervals (default 1h and 4h). At most 15 market and interval combinations."),
    history: z.number().int().min(0).max(20).optional().describe("Number of previous indicator values to include before the latest value, oldest first (default 0)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coins, intervals = ["1h", "4h"], history = 0 }) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await getTechnicalIndicators(client, coins, resolveLiveCoin, intervals, history) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "watch_live_markets",
  "Capture a bounded sample of live Hyperliquid WebSocket data for up to 5 perpetual, Spot or HIP-3 markets over 1 to 30 seconds. Summarises buyer and seller initiated trades, largest trades, top taker wallets, bid and ask spreads, order book depth, funding, open interest and live candles. The connection closes when the capture ends. The initial snapshot of recent trades is reported separately and excluded from trade statistics.",
  {
    coins: z.array(z.string().min(1)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    durationSeconds: z.number().int().min(1).max(30).optional().describe("Capture duration in seconds, including connection time (default 5)"),
    channels: z.array(z.enum(LIVE_CHANNELS)).min(1).max(5).optional().describe("WebSocket channels (default: all channels)"),
    interval: z.enum(CANDLE_INTERVALS).optional().describe("Live candle interval (default 1m)"),
    minTradeNotional: z.number().min(0).optional().describe("Minimum price multiplied by size for trades included in largestTrades; does not filter other statistics"),
    limit: z.number().int().min(1).max(20).optional().describe("Maximum largest trades and top taker wallets per market (default 5)")
  },
  { ...READ_ONLY_ANNOTATIONS, idempotentHint: false },
  async ({ coins, durationSeconds = 5, channels, interval = "1m", minTradeNotional, limit = 5 }, extra) => {
    try {
      const data = await watchLiveMarkets(coins, resolveLiveCoin, {
        durationSeconds,
        channels: channels ?? LIVE_CHANNELS,
        interval,
        ...(minTradeNotional !== undefined ? { minTradeNotional } : {}),
        limit
      }, { testnet: isTestnet, signal: extra.signal });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_market_specifications",
  "Get trading rules for up to 10 Hyperliquid perpetual, Spot or HIP-3 markets: asset IDs, price and size precision, minimum order values, leverage, margin tiers, margin mode and open interest caps. Optionally preview and round an order by coin size or quote amount using exact decimal arithmetic. Does not place orders.",
  {
    markets: z.array(z.object({
      coin: z.string().trim().min(1).describe("Coin symbol, e.g. BTC, HYPE/USDC, xyz:NVDA"),
      price: z.string().regex(/^\d{1,20}(?:\.\d{1,20})?$/).optional().describe("Positive limit price as a decimal string. Defaults to the live mid price, or mark price if unavailable"),
      size: z.string().regex(/^\d{1,20}(?:\.\d{1,20})?$/).optional().describe("Positive order size in coin units as a decimal string"),
      quoteAmount: z.string().regex(/^\d{1,20}(?:\.\d{1,20})?$/).optional().describe("Positive order value in the quote or collateral currency, converted to coin size. Use instead of size"),
      leverage: z.number().int().min(1).max(100).optional().describe("Optional perpetual leverage for checking limits and estimating margin")
    })).min(1).max(10).describe("Markets to inspect, each with an optional order preview"),
    priceRounding: z.enum(ROUNDING_MODES).optional().describe("Price rounding direction (default nearest, halfway rounds up)"),
    sizeRounding: z.enum(ROUNDING_MODES).optional().describe("Size rounding direction (default down)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ markets, priceRounding = "nearest", sizeRounding = "down" }) => {
    try {
      const data = await getMarketSpecifications(client, markets.map(m => ({
        coin: m.coin,
        ...(m.price !== undefined ? { price: m.price } : {}),
        ...(m.size !== undefined ? { size: m.size } : {}),
        ...(m.quoteAmount !== undefined ? { quoteAmount: m.quoteAmount } : {}),
        ...(m.leverage !== undefined ? { leverage: m.leverage } : {})
      })), { priceRounding, sizeRounding });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_account_access",
  "Inspect a public Hyperliquid account's role, address-based request limits, API wallet expiry and multisig configuration. An API wallet address resolves to its owning account. Optionally check whether a specific API wallet is listed. Read-only; no private key is required.",
  {
    user: evmAddressSchema.describe("Public 0x account, subaccount, vault or API wallet address"),
    wallet: evmAddressSchema.optional().describe("Optional public API wallet address to check against the account's authorised API wallets"),
    expiryWarningDays: z.number().int().min(1).max(90).optional().describe("Mark API wallets expiring within this number of days as expiring soon (default 7)")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await inspectAccountAccess(client, args) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "search_markets",
  "Search Hyperliquid perpetual markets across the default DEX and HIP-3 DEXs by coin, display name or keyword. Filter by category, such as crypto, stocks, commodities, indices or FX. Returns live prices, 24h changes, volume, open interest and funding, with pagination and optional market descriptions. Read-only.",
  {
    query: z.string().trim().max(100).optional().describe("Search text matched against coin names, display names, categories and keywords"),
    category: z.string().trim().min(1).max(50).optional().describe("Category filter, case insensitive; use uncategorised for markets without a reported category"),
    dexs: z.array(z.string().max(50)).min(1).max(20).optional().describe("DEX names to search; use default for the main Hyperliquid DEX. Omit to search all DEXs"),
    minVolume: z.number().min(0).optional().describe("Minimum 24h notional trading volume"),
    includeDelisted: z.boolean().optional().describe("Include delisted markets (default false)"),
    sort: z.enum(["relevance", "volume", "openInterest", "gainers", "losers", "name"]).optional().describe("Sort order; defaults to relevance when query is set, otherwise volume"),
    limit: z.number().int().min(1).max(100).optional().describe("Number of markets to return (default 20)"),
    offset: z.number().int().min(0).max(100000).optional().describe("Number of matching markets to skip (default 0)"),
    includeDescriptions: z.boolean().optional().describe("Fetch descriptions for returned markets; requires limit of 10 or fewer")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const query = args.includeDescriptions && args.limit === undefined ? { ...args, limit: 10 } : args;
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await searchMarkets(client, query) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_perp_dexs",
  "Inspect the default Hyperliquid perpetual DEX and HIP-3 DEXs: deployers, collateral tokens, active markets, open interest and limits, net deposits, 24h volume and exchange status. Read-only.",
  {
    dex: z.string().trim().min(1).max(50).optional().describe("One DEX name; use default for the main Hyperliquid DEX. Omit to list the default DEX followed by HIP-3 DEXs"),
    limit: z.number().int().min(1).max(20).optional().describe("Maximum number of DEXs to return (default 10)"),
    marketLimit: z.number().int().min(1).max(50).optional().describe("Number of top markets by open interest to return for each DEX (default 5)")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await inspectPerpDexs(client, args) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "watch_live_accounts",
  "Monitor up to 5 public Hyperliquid accounts, subaccounts or vaults for 1 to 30 seconds over WebSocket. Reports position changes across the default and HIP-3 DEXs, fills, order updates, Spot balances, funding payments, ledger entries and TWAP orders in one timeline. Initial historical snapshots are excluded from live statistics. Optionally return as soon as new activity matches the filters. Read-only; no private key is required.",
  {
    users: z.array(evmAddressSchema).min(1).max(5).describe("Public 0x account, subaccount, vault or API wallet addresses. API wallets resolve to their owning accounts"),
    durationSeconds: z.number().int().min(1).max(30).optional().describe("Capture duration in seconds, including connection time (default 5)"),
    channels: z.array(z.enum(ACCOUNT_CHANNELS)).min(1).max(7).optional().describe("Account data to monitor (default: all channels)"),
    coins: z.array(z.string().trim().min(1)).min(1).max(10).optional().describe("Market filter, e.g. BTC, HYPE/USDC or xyz:NVDA. Spot balances and account-wide ledger entries remain unfiltered"),
    dexs: z.array(z.string().trim().min(1).max(50)).min(1).max(3).optional().describe("Up to 3 DEXs; use default for the main Hyperliquid DEX. Omit for all perpetual DEXs. Open orders and active TWAPs then cover the default DEX"),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum items in each returned list (default 10)"),
    stopOnActivity: z.boolean().optional().describe("End the capture when the first matching live activity arrives (default false)"),
    includeInitialData: z.boolean().optional().describe("Include recent historical records from the first snapshot, reported separately from live activity (default false)")
  },
  { ...READ_ONLY_ANNOTATIONS, idempotentHint: false },
  async (args, extra) => {
    try {
      const data = await watchLiveAccounts(args.users, client, coin => directory.resolveCoin(coin), async dex => {
        const canonical = await directory.canonicalDex(dex);
        if (!canonical) throw new Error("Unknown perpetual DEX: " + dex);
        return canonical;
      }, {
        durationSeconds: args.durationSeconds ?? 5,
        channels: args.channels ?? ACCOUNT_CHANNELS,
        limit: args.limit ?? 10,
        stopOnActivity: args.stopOnActivity ?? false,
        includeInitialData: args.includeInitialData ?? false,
        ...(args.coins ? { coins: args.coins } : {}),
        ...(args.dexs ? { dexs: args.dexs } : {})
      }, { testnet: isTestnet, signal: extra.signal });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

const scenarioChangeSchema = z.number().min(-100).max(1000);
const riskCoinSchema = z.string().trim().min(1).max(80);

server.tool(
  "analyse_position_risk",
  "Analyse perpetual position risk for up to 3 public Hyperliquid accounts, subaccounts or vaults across the default and HIP-3 DEXs. Returns long and short exposure, effective leverage, maintenance margin, distance to liquidation, stop-loss and take-profit coverage, funding estimates and price-change scenarios. Read-only.",
  {
    users: z.array(evmAddressSchema).min(1).max(3).describe("Public 0x EVM addresses of accounts, subaccounts or vaults"),
    dexs: z.array(z.string().trim().min(1).max(50)).min(1).max(20).optional().describe("Perpetual DEXs to check; use default for the main DEX. Omit to check the default DEX and every HIP-3 DEX"),
    scenarios: z.array(z.object({
      name: z.string().trim().min(1).max(100).optional(),
      defaultChangePct: scenarioChangeSchema.optional().describe("Percentage price change for markets without a specific change, from -100 to 1000. Defaults to 0 when coinChanges is set"),
      coinChanges: z.array(z.object({
        coin: riskCoinSchema,
        changePct: scenarioChangeSchema
      })).min(1).max(20).optional().describe("Percentage price changes for individual perpetual markets, overriding defaultChangePct")
    })).max(10).optional().describe("Up to 10 custom price scenarios. Omit for market-wide changes of -20%, -10%, -5%, 5%, 10% and 20%; pass an empty array to skip scenarios"),
    liquidationWarningPct: z.number().gt(0).max(100).optional().describe("Flag positions within this percentage of their liquidation price (default 5)"),
    coins: z.array(riskCoinSchema).min(1).max(20).optional().describe("Filter displayed positions and market exposure only; account summaries and scenarios still include all positions"),
    sort: z.enum(["liquidation", "size"]).optional().describe("Sort displayed positions by proximity to liquidation (default) or by notional size"),
    limit: z.number().int().min(0).max(100).optional().describe("Maximum displayed positions (default 20); 0 omits the position list"),
    offset: z.number().int().min(0).optional().describe("Number of displayed positions to skip; use nextOffset for the next page")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...await analysePositionRisk(client, args) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_volume_profile",
  "Estimate volume profiles for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets from closed candles. Returns price bins, point of control, value area, approximate VWAP and high-volume price ranges above and below the latest close. Supports historical periods. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    interval: z.enum(["5m", "15m", "1h", "4h", "1d"]).optional().describe("Candle interval (default 1h)"),
    hours: z.number().positive().max(2160).optional().describe("Lookback in hours (default 168). Maximum 1000 candles per market."),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. The window ends at the beginning of the candle interval containing this time."),
    bins: z.number().int().min(5).max(50).optional().describe("Number of equally sized price bins (default 20)"),
    valueAreaPct: z.number().min(10).max(100).optional().describe("Percentage of volume in the value area (default 70)")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getVolumeProfiles(client, resolveLiveCoin, args);
      if (result.markets.every(m => m.status === "error")) {
        return { ...jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result }), isError: true as const };
      }
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
    } catch (err) {
      return errorResult(err);
    }
  }
);


server.tool(
  "get_fibonacci_retracement",
  "Calculate Fibonacci retracement and extension levels for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Detects swing highs and lows from closed candles or uses manual anchors. Returns level touches, nearby levels and price areas shared by multiple timeframes. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(1000).optional().describe("Number of closed candles per timeframe (default 200)"),
    pivot: z.number().int().min(1).max(20).optional().describe("Candles on each side used to confirm a swing high or low (default 3)"),
    direction: z.enum(["auto", "up", "down"]).optional().describe("Swing direction (default auto)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    from: z.string().datetime({ offset: true }).optional().describe("Manual starting candle opening time. Requires to, one coin and one interval."),
    to: z.string().datetime({ offset: true }).optional().describe("Manual ending candle opening time. Requires from.")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getFibonacci(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_rsi_divergence",
  "Detect regular and hidden bullish and bearish RSI divergence for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Uses closed candles and reports confirmation times, invalidation and agreement between timeframes. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(30).max(500).optional().describe("Number of closed candles per timeframe (default 200). Additional earlier candles initialise RSI."),
    period: z.number().int().min(2).max(50).optional().describe("RSI period (default 14)"),
    pivot: z.number().int().min(1).max(10).optional().describe("Candles on each side used to confirm an RSI pivot (default 5)"),
    source: z.enum(["close", "high-low"]).optional().describe("Compare closing prices or candle highs and lows (default close)"),
    types: z.array(z.enum(["regular-bullish", "regular-bearish", "hidden-bullish", "hidden-bearish"])).min(1).max(4).optional().describe("Divergence types to return (default all four)"),
    minChange: z.number().min(0).max(100).optional().describe("Minimum RSI difference between two pivots (default 1)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum divergences returned per timeframe, newest first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include closing prices and RSI for each candle (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getRsiDivergence(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_golden_cross",
  "Detect golden crosses and death crosses between fast and slow moving averages (default 50 and 200) for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Supports SMA and EMA and compares the current position of the averages across timeframes. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(500).optional().describe("Number of closed candles per timeframe (default 365). Additional earlier candles initialise the averages."),
    fast: z.number().int().min(2).max(499).optional().describe("Fast moving average period (default 50)"),
    slow: z.number().int().min(3).max(500).optional().describe("Slow moving average period, greater than fast (default 200)"),
    average: z.enum(["sma", "ema"]).optional().describe("Simple or exponential moving averages (default sma)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum crossovers returned per timeframe, newest first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include closing prices and both moving averages for each candle (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getGoldenCross(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_macd",
  "Calculate MACD, its signal line and histogram, and find signal line crosses, zero-line crosses and regular divergence for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Default periods are 12, 26 and 9. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(500).optional().describe("Number of closed candles per timeframe (default 180). Additional earlier candles initialise MACD."),
    fast: z.number().int().min(2).max(199).optional().describe("Fast EMA period (default 12)"),
    slow: z.number().int().min(3).max(200).optional().describe("Slow EMA period, greater than fast (default 26)"),
    signal: z.number().int().min(2).max(100).optional().describe("Signal line EMA period (default 9)"),
    pivot: z.number().int().min(1).max(20).optional().describe("Candles on each side of a divergence turning point (default 5)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum MACD events returned per timeframe, newest first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include closing prices, MACD, signal line and histogram for each candle (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getMacd(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_support_resistance",
  "Find support and resistance zones, breakouts, retests and classic pivot points for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Default pivot is 3 candles on each side and zone tolerance is 1%. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(500).optional().describe("Number of closed candles to analyse (default 180)"),
    pivot: z.number().int().min(1).max(20).optional().describe("Candles on each side of a swing high or low (default 3)"),
    tolerance: z.number().min(0).max(10).optional().describe("Maximum zone width as a percentage (default 1)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum breakout, breakdown and retest events returned, newest first (default 10)"),
    maxZones: z.number().int().min(1).max(50).optional().describe("Maximum zones returned per series, nearest to the latest close (default 10)"),
    includeSeries: z.boolean().optional().describe("Include OHLC candles (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getSupportResistance(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);
server.tool(
  "get_order_blocks",
  "Detect bullish and bearish order blocks, retests and breaker blocks for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Default displacement is 1.5 times average true range and structure is 3 candles. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(500).optional().describe("Number of closed candles to analyse (default 180)"),
    structure: z.number().int().min(1).max(20).optional().describe("Number of preceding candles whose high or low must be broken (default 3)"),
    displacement: z.number().min(0.1).max(10).optional().describe("Minimum candle body as a multiple of average true range (default 1.5)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum order block detection, retest and invalidation events returned, newest first (default 10)"),
    maxZones: z.number().int().min(1).max(50).optional().describe("Maximum order blocks returned per series, active blocks first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include OHLC candles (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getOrderBlocks(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);server.tool(
  "get_fair_value_gaps",
  "Detect bullish and bearish fair value gaps, partial and full fills, and inverse fair value gaps for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Default minimum gap size is 0.1% of the middle candle closing price. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(500).optional().describe("Number of closed candles to analyse (default 180)"),
    minSize: z.number().min(0).max(10).optional().describe("Minimum gap size as a percentage of the middle candle closing price (default 0.1)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum fair value gap detection, fill and inversion events returned, newest first (default 10)"),
    maxZones: z.number().int().min(1).max(50).optional().describe("Maximum fair value gaps returned per series, unfilled gaps first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include OHLC candles (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getFairValueGaps(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);
server.tool(
  "get_head_and_shoulders",
  "Detect head and shoulders and inverse head and shoulders patterns, necklines, breakouts, retests and measured-move levels for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Default shoulder tolerance is 3%. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(500).optional().describe("Number of closed candles to analyse (default 180)"),
    shoulderTolerance: z.number().min(0).max(20).optional().describe("Maximum difference between shoulder prices as a percentage of their average (default 3)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum pattern detection, breakout, retest and invalidation events returned, newest first (default 10)"),
    maxPatterns: z.number().int().min(1).max(50).optional().describe("Maximum head and shoulders patterns returned per series, active patterns first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include OHLC candles (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getHeadAndShoulders(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);
server.tool(
  "get_trend_lines",
  "Draw rising and falling trend lines and parallel channels, and detect touches, breakouts, retests and false breaks for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Default tolerance is 0.5%. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(500).optional().describe("Number of closed candles to analyse (default 180)"),
    tolerance: z.number().min(0).max(10).optional().describe("Touch and break threshold as a percentage of the trend line price (default 0.5)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum trend line events returned, newest first (default 10)"),
    maxPatterns: z.number().int().min(1).max(50).optional().describe("Maximum trend lines returned per series, active lines first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include OHLC candles (default false)"),
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getTrendLines(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_trading_capacity",
  "Read a public Hyperliquid account's buy and sell capacity, leverage, positions and open orders for up to 10 default perpetual or HIP-3 markets. Omit coins to discover markets from current positions and open orders. Optionally preview proposed orders without submitting them. Read-only.",
  {
    user: evmAddressSchema.describe("Public 0x address of the account, vault or API wallet"),
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(10).optional().describe("Perpetual markets, e.g. BTC, ETH, xyz:NVDA. Omit to discover current positions and open orders."),
    orders: z.array(z.object({
      coin: z.string().trim().min(1).max(80),
      side: z.enum(["buy", "sell"]),
      size: z.number().positive().optional().describe("Order size in coin units. Provide either size or notional."),
      notional: z.number().positive().optional().describe("Order value in the market's collateral currency. Rounded down to the market's size decimals."),
      price: z.number().positive().optional().describe("Limit price. Defaults to the current mark price."),
      reduceOnly: z.boolean().optional().describe("Check whether the order only reduces the current position (default false)")
    })).min(1).max(10).optional().describe("Optional orders to preview independently. No order is submitted.")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      for (const [index, order] of (args.orders ?? []).entries()) {
        if ((order.size === undefined) === (order.notional === undefined)) {
          throw new Error("Order " + index + " must provide exactly one of size or notional.");
        }
      }
      const result = await getTradingCapacity(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.length > 0 && result.markets.every(m => m.status === "error")
        ? { ...output, isError: true as const }
        : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_adx",
  "Calculate ADX, +DI and -DI from closed candles for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Compare trend strength and direction between timeframes and return recent directional and threshold crossings. Defaults to BTC on 1h, 4h and 1d with a period of 14. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).optional().describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA (default BTC)"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(1000).optional().describe("Number of closed candles per timeframe (default 250), at least twice period"),
    period: z.number().int().min(2).max(100).optional().describe("ADX period (default 14)"),
    threshold: z.number().min(1).max(100).optional().describe("ADX threshold for a strong trend (default 25)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum recent events returned per timeframe, newest first (default 10)"),
    includeSeries: z.boolean().optional().describe("Include ADX, +DI and -DI for each candle after the latest gap (default false)")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getAdx(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_market_structure",
  "Detect market structure, break of structure (BOS), change of character (CHoCH) and liquidity sweeps from closed candles for up to 5 Hyperliquid perpetual, Spot or HIP-3 markets across up to 5 candle timeframes. Returns confirmed swings, equal highs and lows, and premium or discount ranges. Defaults to BTC on 1h, 4h and 1d. Read-only.",
  {
    coins: z.array(z.string().trim().min(1).max(80)).min(1).max(5).optional().describe("Coin symbols, e.g. BTC, HYPE/USDC, xyz:NVDA (default BTC)"),
    intervals: z.array(z.enum(["5m", "15m", "1h", "4h", "1d"])).min(1).max(5).optional().describe("Distinct candle intervals (default 1h, 4h, 1d)"),
    count: z.number().int().min(10).max(1000).optional().describe("Number of closed candles per timeframe (default 250), at least twice swing plus 1"),
    swing: z.number().int().min(1).max(20).optional().describe("Candles on each side used to confirm a swing point (default 3)"),
    breakBuffer: z.number().min(0).max(5).optional().describe("Percentage beyond a swing level required for a closing break (default 0)"),
    tolerance: z.number().min(0).max(5).optional().describe("Percentage tolerance for equal highs and equal lows (default 0.2)"),
    endTime: z.string().datetime({ offset: true }).optional().describe("Optional historical end time in ISO 8601 format. Each window ends at the beginning of the candle interval containing this time."),
    limit: z.number().int().min(1).max(50).optional().describe("Maximum recent events returned per timeframe, newest first (default 10)"),
    eventType: z.enum(EVENT_TYPES).optional().describe("Return only this type of event without changing the calculated structure")
  },
  READ_ONLY_ANNOTATIONS,
  async (args) => {
    try {
      const result = await getMarketStructure(client, resolveLiveCoin, args);
      const output = jsonResult({ network: isTestnet ? "testnet" : "mainnet", ...result });
      return result.markets.every(m => m.status === "error") ? { ...output, isError: true as const } : output;
    } catch (err) {
      return errorResult(err);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error starting hyperliquid-api-mcp:", err);
  process.exit(1);
});
