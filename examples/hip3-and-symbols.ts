/**
 * Spot, HIP-3 and error handling walkthrough for hyperliquid-api-mcp.
 *
 * Spawns the built server over MCP stdio and calls read-only tools against
 * live public Hyperliquid data. No API keys or wallet are needed.
 *
 *   npm run build
 *   npm run example:hip3-and-symbols
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(here, "../dist/index.js");

// Public address whose positions and open orders are on the xyz HIP-3 DEX.
const HIP3_TRADER = "0x46921f6961bdb411b756c9712f6bdb58fbd9164f";

interface ToolText {
  isError: boolean;
  text: string;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<ToolText> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text?: string }[] | undefined;
  const first = content?.[0];
  return { isError: result.isError === true, text: first?.text ?? "" };
}

function parse<T>(r: ToolText, name: string): T {
  if (r.isError) throw new Error(`${name} failed: ${r.text}`);
  return JSON.parse(r.text) as T;
}

async function main(): Promise<void> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], stderr: "pipe" });
  const client = new Client({ name: "hyperliquid-api-mcp-hip3-example", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    console.log("Symbol resolution through the SDK resolveAsset() helper");
    for (const coin of ["btc", "KPEPE", "hype/usdc", "PURR/USDC", "XYZ:nvda"]) {
      const book = parse<{ coin: string; market: string; bids: { px: string }[]; asks: { px: string }[] }>(
        await call(client, "get_order_book", { coin, depth: 1 }),
        "get_order_book"
      );
      console.log(`  get_order_book ${coin.padEnd(10)} -> ${book.coin.padEnd(10)} (${book.market}) best bid ${book.bids[0]?.px}, best ask ${book.asks[0]?.px}`);
    }

    const mids = parse<{ mids: Record<string, string>; unmatchedCoins?: string[]; hint?: string }>(
      await call(client, "get_all_mids", { coins: ["HYPE/USDC", "xyz:NVDA", "io:NVDA", "NVDA"] }),
      "get_all_mids"
    );
    console.log(`  get_all_mids [HYPE/USDC, xyz:NVDA, io:NVDA, NVDA] -> ${JSON.stringify(mids.mids)}`);
    console.log(`    unmatchedCoins ${JSON.stringify(mids.unmatchedCoins)}: ${mids.hint ?? ""}`);

    console.log("\nHIP-3 coverage across tools (no dex argument)");
    const summary = parse<{ marketsAvailable: number; markets: { coin: string; dex: string | null; dayNtlVlm?: string }[] }>(
      await call(client, "get_perp_market_summary", { limit: 10 }),
      "get_perp_market_summary"
    );
    console.log(`  get_perp_market_summary top 10 of ${summary.marketsAvailable} active perpetuals by 24h volume:`);
    for (const m of summary.markets) {
      console.log(`    ${m.coin.padEnd(12)} dex=${(m.dex ?? "default").padEnd(8)} 24h volume $${Math.round(Number(m.dayNtlVlm ?? 0)).toLocaleString("en-GB")}`);
    }

    const funding = parse<{ marketsScreened: number; highestPositive: { coin: string; fundingRateAnnualisedPct: number }[] }>(
      await call(client, "get_top_funding_rates", { limit: 3, minDayNotionalVolumeUsd: 1_000_000 }),
      "get_top_funding_rates"
    );
    console.log(
      `  get_top_funding_rates screened ${funding.marketsScreened} markets with at least $1m 24h volume; highest positive: ` +
        funding.highestPositive.map(f => `${f.coin} ${f.fundingRateAnnualisedPct}% annualised`).join(", ")
    );

    const account = parse<{ perpSummary: { assetPositions: unknown[] }; hip3: { positionCount: number; accounts: { dex: string; positions: number }[] } }>(
      await call(client, "get_account_summary", { user: HIP3_TRADER }),
      "get_account_summary"
    );
    console.log(
      `  get_account_summary ${HIP3_TRADER}: ${account.perpSummary.assetPositions.length} default DEX positions, ` +
        `${account.hip3.positionCount} HIP-3 positions (${account.hip3.accounts.map(a => `${a.dex}: ${a.positions}`).join(", ")})`
    );
    const orders = parse<{ count: number; countByDex: Record<string, number> }>(
      await call(client, "get_open_orders", { user: HIP3_TRADER }),
      "get_open_orders"
    );
    console.log(`  get_open_orders: ${orders.count} open orders ${JSON.stringify(orders.countByDex)}`);

    console.log("\nReadable errors");
    for (const [name, args] of [
      ["get_order_book", { coin: "NVDA" }],
      ["get_order_book", { coin: "MATIC" }],
      ["get_order_book", { coin: "NOPE" }],
      ["get_funding_history", { coin: "HYPE/USDC" }],
      ["get_perp_market_summary", { dex: "nope" }]
    ] as [string, Record<string, unknown>][]) {
      const r = await call(client, name, args);
      console.log(`  ${name} ${JSON.stringify(args)} -> ${r.isError ? "error: " : ""}${r.text}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((err: unknown) => {
  console.error("Example failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
