import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(__dirname, "../dist/index.js");

const HLP_VAULT_ADDRESS = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303";

function parseJsonToolResult(result, toolName) {
  if (result.isError) {
    throw new Error(`Tool ${toolName} returned isError=true: ${JSON.stringify(result.content)}`);
  }
  const first = result.content?.[0];
  if (!first || first.type !== "text") {
    throw new Error(`Tool ${toolName} did not return text content`);
  }
  return JSON.parse(first.text);
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    stderr: "pipe",
  });

  const client = new Client(
    { name: "hyperliquid-api-mcp-demo", version: "0.1.0" },
    { capabilities: {} }
  );

  await client.connect(transport);

  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    if (names.length !== 47) {
      throw new Error(`Expected 47 tools, got ${names.length}: ${names.join(", ")}`);
    }
    console.log(`[PASS] listTools: ${names.length} tools registered (${names.join(", ")})`);

    const mids = parseJsonToolResult(
      await client.callTool({ name: "get_all_mids", arguments: { coins: ["BTC", "ETH", "SOL", "HYPE"] } }),
      "get_all_mids"
    );
    console.log(`[PASS] get_all_mids (${mids.network}): BTC=${mids.mids.BTC}, ETH=${mids.mids.ETH}, SOL=${mids.mids.SOL}, HYPE=${mids.mids.HYPE}`);

    const book = parseJsonToolResult(
      await client.callTool({ name: "get_order_book", arguments: { coin: "ETH", depth: 5 } }),
      "get_order_book"
    );
    console.log(`[PASS] get_order_book (ETH): ${book.bids.length} bids / ${book.asks.length} asks, top=${book.bids[0]?.px}/${book.asks[0]?.px}`);

    const summary = parseJsonToolResult(
      await client.callTool({ name: "get_perp_market_summary", arguments: { limit: 5 } }),
      "get_perp_market_summary"
    );
    const topCoins = summary.markets.map((m) => m.coin).join(", ");
    console.log(`[PASS] get_perp_market_summary: top 5 by 24h volume = ${topCoins}`);

    const funding = parseJsonToolResult(
      await client.callTool({ name: "get_funding_history", arguments: { coin: "BTC", hours: 12 } }),
      "get_funding_history"
    );
    console.log(`[PASS] get_funding_history (BTC, 12h): ${funding.count} intervals`);

    const predicted = parseJsonToolResult(
      await client.callTool({ name: "get_predicted_fundings", arguments: { coins: ["BTC", "ETH"] } }),
      "get_predicted_fundings"
    );
    console.log(`[PASS] get_predicted_fundings: ${predicted.count} coins returned`);

    const candles = parseJsonToolResult(
      await client.callTool({ name: "get_candles", arguments: { coin: "BTC", interval: "1h", hours: 12 } }),
      "get_candles"
    );
    console.log(`[PASS] get_candles (BTC 1h, 12h): ${candles.count} candles`);

    const trades = parseJsonToolResult(
      await client.callTool({ name: "get_recent_trades", arguments: { coin: "BTC", limit: 5 } }),
      "get_recent_trades"
    );
    console.log(`[PASS] get_recent_trades (BTC): ${trades.count} trades`);

    const account = parseJsonToolResult(
      await client.callTool({ name: "get_account_summary", arguments: { user: HLP_VAULT_ADDRESS } }),
      "get_account_summary"
    );
    console.log(`[PASS] get_account_summary (HLP vault): accountValue=${account.perpSummary?.marginSummary?.accountValue ?? "n/a"}`);

    const slip = parseJsonToolResult(
      await client.callTool({ name: "estimate_order_slippage", arguments: { coin: "BTC", side: "buy", notionalUsd: 250000 } }),
      "estimate_order_slippage"
    );
    console.log(`[PASS] estimate_order_slippage (BTC buy $250,000): vwap=${slip.vwapFillPrice}, slippage=${slip.estimatedSlippageBps} bps, levels=${slip.levelsWalked}`);

    const topFunding = parseJsonToolResult(
      await client.callTool({ name: "get_top_funding_rates", arguments: { limit: 3, minDayNotionalVolumeUsd: 1000000 } }),
      "get_top_funding_rates"
    );
    console.log(`[PASS] get_top_funding_rates: screened ${topFunding.marketsScreened} markets, top positive=${topFunding.highestPositive[0]?.coin}, most negative=${topFunding.mostNegative[0]?.coin}`);

    const imbalance = parseJsonToolResult(
      await client.callTool({ name: "get_order_book_imbalance", arguments: { coin: "ETH", depth: 10 } }),
      "get_order_book_imbalance"
    );
    console.log(`[PASS] get_order_book_imbalance (ETH, 10 levels): imbalance=${imbalance.imbalance} (${imbalance.pressure})`);

    const portfolio = parseJsonToolResult(
      await client.callTool({ name: "get_portfolio", arguments: { user: HLP_VAULT_ADDRESS, period: "week", maxPoints: 3 } }),
      "get_portfolio"
    );
    console.log("[PASS] get_portfolio (HLP vault): " + portfolio.periods.length + " period");

    const history = parseJsonToolResult(
      await client.callTool({ name: "get_account_history", arguments: { user: HLP_VAULT_ADDRESS, kind: "ledger", days: 1, limit: 0 } }),
      "get_account_history"
    );
    console.log("[PASS] get_account_history (HLP vault): " + history.matchingCount + " ledger events, complete=" + history.complete);

    const indicators = parseJsonToolResult(
      await client.callTool({ name: "get_technical_indicators", arguments: { coins: ["BTC"], intervals: ["1h", "4h"] } }),
      "get_technical_indicators"
    );
    console.log("[PASS] get_technical_indicators: " + indicators.results.map((r) => r.interval + " RSI " + r.latest.rsi14).join(", "));

    const live = parseJsonToolResult(
      await client.callTool({ name: "watch_live_markets", arguments: { coins: ["BTC", "HYPE/USDC"], durationSeconds: 2 } }),
      "watch_live_markets"
    );
    console.log("[PASS] watch_live_markets: " + live.markets.map((m) => m.coin + " " + m.trades.count + " live trades").join(", "));

    const specs = parseJsonToolResult(
      await client.callTool({ name: "get_market_specifications", arguments: { markets: [{ coin: "BTC", quoteAmount: "100" }, { coin: "HYPE/USDC" }] } }),
      "get_market_specifications"
    );
    if (specs.successful !== 2) throw new Error("Expected specifications for two markets: " + JSON.stringify(specs.markets));
    console.log("[PASS] get_market_specifications: " + specs.markets.map((m) => m.coin).join(", "));

    const access = parseJsonToolResult(
      await client.callTool({ name: "get_account_access", arguments: { user: "0x0000000000000000000000000000000000000000" } }),
      "get_account_access"
    );
    if (!access.accountRole) throw new Error("Expected an account role: " + JSON.stringify(access));
    console.log("[PASS] get_account_access: " + access.accountRole.role);

    const search = parseJsonToolResult(
      await client.callTool({ name: "search_markets", arguments: { query: "BTC", limit: 5, includeDescriptions: true } }),
      "search_markets"
    );
    if (!search.markets?.some((m) => m.coin === "BTC")) throw new Error("Expected BTC in market search: " + JSON.stringify(search));
    console.log("[PASS] search_markets: " + search.markets.map((m) => m.coin).join(", "));

    const perpDexs = parseJsonToolResult(
      await client.callTool({ name: "get_perp_dexs", arguments: { limit: 2, marketLimit: 2 } }),
      "get_perp_dexs"
    );
    if (perpDexs.dexs?.[0]?.dex !== "default") throw new Error("Expected perpetual DEXs: " + JSON.stringify(perpDexs));
    console.log("[PASS] get_perp_dexs: " + perpDexs.dexs.map((d) => d.dex).join(", "));

    const liveAccounts = parseJsonToolResult(
      await client.callTool({ name: "watch_live_accounts", arguments: { users: [HLP_VAULT_ADDRESS], durationSeconds: 2, limit: 3 } }),
      "watch_live_accounts"
    );
    if (!liveAccounts.accounts?.[0]?.positions) throw new Error("Expected live account positions: " + JSON.stringify(liveAccounts));
    console.log("[PASS] watch_live_accounts: " + liveAccounts.accounts[0].positions.dexs.length + " DEXs, " + liveAccounts.timeline.count + " live events");
    const positionRisk = parseJsonToolResult(
      await client.callTool({ name: "analyse_position_risk", arguments: { users: [HLP_VAULT_ADDRESS], dexs: ["default"], limit: 3 } }),
      "analyse_position_risk"
    );
    console.log("[PASS] analyse_position_risk: " + positionRisk.positionSummary.total + " positions");

    console.log("All live MCP stdio smoke checks passed.");
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error("Smoke check failed:", err);
  process.exit(1);
});
