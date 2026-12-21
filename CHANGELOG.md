# Changelog

All notable changes to `hyperliquid-api-mcp` are documented here.

## 1.1.0

- Added `estimate_order_slippage`: walks the live L2 order book for a coin, side, and size or USD notional, and returns VWAP fill price, best bid and ask, spread in bps, slippage versus mid, price impact versus the touch, levels walked, and base tier maker and taker fee estimates.
- Added `get_top_funding_rates`: ranks live perpetual markets by highest positive and most negative hourly and annualised funding, with mark price, open interest, 24h notional volume, and optional volume, open interest, and HIP-3 `dex` filters.
- Added `get_order_book_imbalance`: measures resting bid and ask depth and the book imbalance ratio, with an optional price band around the mid.
- Added unit checks for the new analysis logic (`npm test`) and runs them in CI.
- Extended the live MCP stdio smoke script to cover all 13 tools.
- Documented the new tools in the README with live mainnet example output.
- Reported server version 1.1.0 to MCP clients.

## 0.1.1

- Added `mcpName` and `server.json` metadata plus GitHub Actions OIDC workflow for publishing to the Official MCP Registry (`io.github.harbourlark/hyperliquid-api-mcp`).
- Expanded README with quick-start configs for Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, and MCP Inspector, plus full tool parameter reference, prompt examples, and troubleshooting.
- Added ready-to-copy client config templates under `examples/`.
- Added live stdio MCP client demo and smoke script (`examples/mcp-client-demo.mjs`, `npm run smoke`).
- Added `SECURITY.md`, `CONTRIBUTING.md`, and `CHANGELOG.md`.
- Normalised `package.json` `bin` path for clean `npx` execution.

## 0.1.0

- Initial release with 10 read-only Hyperliquid MCP tools built on `@siebly/hyperliquid-api` and `@modelcontextprotocol/sdk`.
- Supports mainnet and testnet (`--testnet` or `HYPERLIQUID_TESTNET=true`) plus optional HIP-3 `dex` routing.
