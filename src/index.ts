#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RestClient, type GetCandlesRequest } from "@siebly/hyperliquid-api";
import { z } from "zod";
import { estimateSlippage, rankFundingRates, orderBookImbalance } from "./analytics.js";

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

const COIN_HINT =
  "Use a perpetual ticker such as BTC, a spot pair such as PURR/USDC or @107, or a HIP-3 coin such as xyz:AAPL. Letter case is ignored.";

function errorResult(error: unknown, prefix = "Hyperliquid request failed") {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `${prefix}: ${formatError(error)}` }]
  };
}

/** Readable message for any rejection, including non-Error objects that String() renders as "[object Object]". */
function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/\s*Call refreshAssetMetadata\(\) after a new listing\./, "").trim();
  }
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === "string" && message) return message;
    try {
      return JSON.stringify(error) ?? "Unknown error";
    } catch {
      return "Unknown error";
    }
  }
  return String(error);
}

function isUnknownCoinError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Unknown Hyperliquid asset");
}

/**
 * Resolves a coin to the name Hyperliquid expects in requests: spot pairs such as
 * HYPE/USDC become @107, and lower-case input such as btc is retried as BTC.
 */
async function resolveCoin(coin: string): Promise<string> {
  try {
    return await client.nameToCoin(coin);
  } catch (err) {
    const upper = coin.toUpperCase();
    if (isUnknownCoinError(err) && upper !== coin) {
      try {
        return await client.nameToCoin(upper);
      } catch {
        // fall through to the unknown coin message
      }
    }
    if (isUnknownCoinError(err)) {
      throw new Error(`Unknown Hyperliquid coin "${coin}". ${COIN_HINT}`);
    }
    throw err;
  }
}

async function assertKnownDex(dex: string | undefined): Promise<void> {
  if (!dex) return;
  const dexes = await client.getPerpDexs();
  const names = dexes.flatMap(d => (d ? [d.name] : []));
  if (!names.includes(dex)) {
    throw new Error(`Unknown HIP-3 perp DEX "${dex}". Known DEX names: ${names.join(", ")}. Omit dex for the default perpetual markets.`);
  }
}

/** Matches a requested coin against a response key, accepting lower case and a bare HIP-3 ticker such as AAPL for xyz:AAPL. */
function coinMatches(key: string, wanted: string, dex?: string): boolean {
  const k = key.toUpperCase();
  const w = wanted.toUpperCase();
  if (k === w) return true;
  return Boolean(dex) && k === `${dex!.toUpperCase()}:${w}`;
}

function unmatchedCoins(requested: string[], keys: string[], dex?: string): string[] {
  return requested.filter(w => !keys.some(k => coinMatches(k, w, dex)));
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
  "Get live mid prices for Hyperliquid markets. Pass optional coins to filter the response.",
  {
    coins: z.array(z.string().min(1)).optional().describe("Optional list of coin symbols, e.g. ['BTC', 'ETH', 'SOL', 'HYPE']"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name; omit for the default perp and spot markets")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coins, dex }) => {
    try {
      await assertKnownDex(dex);
      const mids = await client.getAllMids(dex ? { dex } : undefined);
      if (coins && coins.length > 0) {
        const filtered: Record<string, string> = {};
        for (const [k, v] of Object.entries(mids)) {
          if (coins.some(c => coinMatches(k, c, dex))) filtered[k] = v;
        }
        const unmatched = unmatchedCoins(coins, Object.keys(mids), dex);
        return jsonResult({
          network: isTestnet ? "testnet" : "mainnet",
          mids: filtered,
          ...(unmatched.length > 0 ? { unmatchedCoins: unmatched, hint: COIN_HINT } : {})
        });
      }
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", count: Object.keys(mids).length, mids });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_order_book",
  "Get a live L2 order book snapshot (up to 20 levels per side) for a Hyperliquid coin.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, SOL, HYPE"),
    depth: z.number().int().min(1).max(20).optional().describe("Max levels per side to return (default 10)"),
    nSigFigs: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional().describe("Optional price aggregation significant figures")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, depth = 10, nSigFigs }) => {
    try {
      const book = await client.getOrderBook({ coin: await resolveCoin(coin), nSigFigs });
      if (!book) {
        return jsonResult({ coin, error: "Order book not found for coin" });
      }
      const [bids, asks] = book.levels;
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        coin: book.coin,
        time: book.time,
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
  "Get Hyperliquid perpetual market metadata and live contexts (mark price, oracle price, funding rate, open interest, 24h volume).",
  {
    coins: z.array(z.string().min(1)).optional().describe("Optional coin filter, e.g. ['BTC', 'ETH', 'HYPE']"),
    limit: z.number().int().min(1).max(100).optional().describe("Max markets to return sorted by 24h volume (default 20)"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coins, limit = 20, dex }) => {
    try {
      await assertKnownDex(dex);
      const [meta, contexts] = await client.getPerpAssetContexts(dex ? { dex } : undefined);
      const wanted = coins && coins.length > 0 ? coins : null;
      const rows = meta.universe
        .map((asset, i) => {
          const ctx = contexts[i];
          return {
            coin: asset.name,
            maxLeverage: asset.maxLeverage,
            szDecimals: asset.szDecimals,
            markPx: ctx?.markPx,
            oraclePx: ctx?.oraclePx,
            midPx: ctx?.midPx,
            funding: ctx?.funding,
            openInterest: ctx?.openInterest,
            dayNtlVlm: ctx?.dayNtlVlm
          };
        })
        .filter(row => !wanted || wanted.some(c => coinMatches(row.coin, c, dex)))
        .sort((a, b) => Number(b.dayNtlVlm ?? 0) - Number(a.dayNtlVlm ?? 0))
        .slice(0, wanted ? wanted.length : limit);

      const unmatched = wanted ? unmatchedCoins(wanted, meta.universe.map(a => a.name), dex) : [];
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        count: rows.length,
        markets: rows,
        ...(unmatched.length > 0 ? { unmatchedCoins: unmatched, hint: COIN_HINT } : {})
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_funding_history",
  "Get historical hourly funding rates for a Hyperliquid perpetual market.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, HYPE"),
    hours: z.number().int().min(1).max(720).optional().describe("Lookback window in hours (default 24)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, hours = 24 }) => {
    try {
      const endTime = Date.now();
      const startTime = endTime - hours * 3_600_000;
      const resolved = await resolveCoin(coin);
      if (resolved.startsWith("@") || resolved.includes("/")) {
        throw new Error(`"${coin}" is a spot pair (${resolved}). Funding history is only available for perpetual markets.`);
      }
      const history = await client.getFundingHistory({ coin: resolved, startTime, endTime });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", coin, count: history.length, history });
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
      const filtered = wanted
        ? predicted.filter(([coin]) => wanted.some(c => coinMatches(coin, c)))
        : predicted.slice(0, 25);
      const unmatched = wanted ? unmatchedCoins(wanted, predicted.map(([coin]) => coin)) : [];
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        count: filtered.length,
        predicted: filtered,
        ...(unmatched.length > 0 ? { unmatchedCoins: unmatched, hint: COIN_HINT } : {})
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_candles",
  "Get OHLCV candle snapshots for a Hyperliquid market.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, HYPE"),
    interval: z.enum(CANDLE_INTERVALS).describe("Candle interval, e.g. 5m, 15m, 1h, 4h, 1d"),
    hours: z.number().int().min(1).max(2160).optional().describe("Lookback window in hours (default 24)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, interval, hours = 24 }) => {
    try {
      const endTime = Date.now();
      const startTime = endTime - hours * 3_600_000;
      const candles = await client.getCandles({ coin: await resolveCoin(coin), interval, startTime, endTime });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", coin, interval, count: candles.length, candles });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_recent_trades",
  "Get recent public trades for a Hyperliquid market.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, HYPE"),
    limit: z.number().int().min(1).max(100).optional().describe("Max trades to return (default 20)")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, limit = 20 }) => {
    try {
      const trades = await client.getRecentTrades({ coin: await resolveCoin(coin) });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", coin, count: Math.min(trades.length, limit), trades: trades.slice(0, limit) });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_account_summary",
  "Get public Hyperliquid perpetual positions, margin summary, and spot balances for any 0x EVM address.",
  {
    user: evmAddressSchema.describe("Public 0x EVM wallet address"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, dex }) => {
    try {
      await assertKnownDex(dex);
      const [perpSummary, spotBalances] = await Promise.all([
        client.getPerpAccountSummary(dex ? { user, dex } : { user }),
        client.getSpotBalances({ user })
      ]);
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        user,
        perpSummary,
        spotBalances
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "get_open_orders",
  "Get currently open Hyperliquid orders for a public 0x EVM address.",
  {
    user: evmAddressSchema.describe("Public 0x EVM wallet address"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ user, dex }) => {
    try {
      await assertKnownDex(dex);
      const orders = await client.getOpenOrders(dex ? { user, dex } : { user });
      return jsonResult({ network: isTestnet ? "testnet" : "mainnet", user, count: orders.length, orders });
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
  "estimate_order_slippage",
  "Estimate the average fill price and slippage of a market order by walking the live Hyperliquid L2 order book for a coin, side, and size (coin units) or USD notional. Returns VWAP fill price, best bid and ask, spread in bps, estimated slippage versus mid in bps, price impact versus the touch, levels walked, and estimated maker and taker fees at base tier.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, SOL, HYPE"),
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
      const book = await client.getOrderBook({ coin: await resolveCoin(coin), nSigFigs });
      if (!book) {
        return jsonResult({ coin, error: "Order book not found for coin" });
      }
      const estimate = estimateSlippage(book, { coin: book.coin, side, size, notionalUsd });
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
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
  "Screen live Hyperliquid perpetual markets by current funding rate. Returns the highest positive hourly and annualised funding rates (shorts receive funding) and the most negative rates (longs receive funding), with mark price, open interest, and 24h notional volume, for carry and funding rate screening.",
  {
    limit: z.number().int().min(1).max(50).optional().describe("Max markets per list (default 10)"),
    minDayNotionalVolumeUsd: z.number().min(0).optional().describe("Skip markets below this 24h notional volume in USD (default 0)"),
    minOpenInterestUsd: z.number().min(0).optional().describe("Skip markets below this open interest in USD (default 0)"),
    dex: z.string().optional().describe("Optional HIP-3 perp DEX name")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ limit = 10, minDayNotionalVolumeUsd = 0, minOpenInterestUsd = 0, dex }) => {
    try {
      await assertKnownDex(dex);
      const [meta, contexts] = await client.getPerpAssetContexts(dex ? { dex } : undefined);
      const markets = meta.universe.map((asset, i) => ({
        coin: asset.name,
        isDelisted: asset.isDelisted,
        funding: contexts[i]?.funding,
        markPx: contexts[i]?.markPx,
        openInterest: contexts[i]?.openInterest,
        dayNtlVlm: contexts[i]?.dayNtlVlm,
        premium: contexts[i]?.premium
      }));
      const ranked = rankFundingRates(markets, { limit, minDayNotionalVolumeUsd, minOpenInterestUsd });
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        dex: dex ?? null,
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
  "Measure resting bid versus ask liquidity on the live Hyperliquid L2 order book for a coin. Returns bid and ask depth in coin units and USD, the imbalance ratio from -1 (ask heavy) to 1 (bid heavy), spread in bps, and an optional imbalance within a price band around the mid.",
  {
    coin: z.string().min(1).describe("Coin symbol, e.g. BTC, ETH, SOL, HYPE"),
    depth: z.number().int().min(1).max(20).optional().describe("Levels per side to include (default 10)"),
    bandBps: z.number().positive().max(1000).optional().describe("Optional price band around the mid in bps for a second imbalance reading"),
    nSigFigs: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional().describe("Optional price aggregation significant figures")
  },
  READ_ONLY_ANNOTATIONS,
  async ({ coin, depth = 10, bandBps, nSigFigs }) => {
    try {
      const book = await client.getOrderBook({ coin: await resolveCoin(coin), nSigFigs });
      if (!book) {
        return jsonResult({ coin, error: "Order book not found for coin" });
      }
      return jsonResult({
        network: isTestnet ? "testnet" : "mainnet",
        ...orderBookImbalance(book, { depth, bandBps })
      });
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
