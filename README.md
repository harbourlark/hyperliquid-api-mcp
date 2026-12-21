# hyperliquid-api-mcp

[![npm version](https://img.shields.io/npm/v/hyperliquid-api-mcp.svg)](https://www.npmjs.com/package/hyperliquid-api-mcp)
[![CI](https://github.com/harbourlark/hyperliquid-api-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/harbourlark/hyperliquid-api-mcp/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-blue.svg)](https://github.com/harbourlark/hyperliquid-api-mcp/blob/main/package.json)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)
[![hyperliquid-api-mcp MCP server](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp/badges/score.svg)](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.harbourlark%2Fhyperliquid--api--mcp-1f6feb)](https://registry.modelcontextprotocol.io/v0/servers?search=harbourlark)

A lightweight, strictly read-only Model Context Protocol (MCP) server for querying live Hyperliquid perpetual and spot market data, L2 order books, funding rates, OHLCV candles, recent trades, and public `0x` account state from Claude Desktop, Claude Code, Cursor, Windsurf, VS Code, or any MCP-compatible client.

Built in TypeScript on top of [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api) ([Hyperliquid docs](https://docs.siebly.com/hyperliquid/), [Siebly overview](https://siebly.io/sdk/hyperliquid/javascript), [siebly.com](https://siebly.com)) and `@modelcontextprotocol/sdk`.

Need cross-exchange market data beyond Hyperliquid? See the companion multi-exchange MCP server [`crypto-exchange-mcp-server`](https://github.com/harbourlark/crypto-exchange-mcp-server), which covers all 10 active [Siebly](https://siebly.com) TypeScript SDKs (`@siebly/hyperliquid-api`, `binance`, `bybit-api`, `okx-api`, `bitget-api`, `kucoin-api`, `gateio-api`, `coinbase-api`, `@siebly/kraken-api`, and `@siebly/htx-api`).

## Why use this server

- **Zero API keys required**: connects to Hyperliquid public mainnet or testnet endpoints through `@siebly/hyperliquid-api` with no wallet private keys or secrets.
- **10 focused, typed tools**: Zod-validated inputs for mids, L2 books, perp contexts, funding history, cross-venue predicted funding, candles, trades, and public `0x` account inspection.
- **HIP-3 `dex` support**: optional `dex` parameter on `get_all_mids`, `get_perp_market_summary`, `get_account_summary`, and `get_open_orders`.
- **Single-command install**: runs directly via `npx -y hyperliquid-api-mcp` on Node.js 20+ with no build step.

## Quick start (npx)

Requires Node.js 20+.

```bash
npx -y hyperliquid-api-mcp
```

### Claude Desktop

Add to `claude_desktop_config.json` (also saved in [`examples/claude_desktop_config.json`](./examples/claude_desktop_config.json)):

```json
{
  "mcpServers": {
    "hyperliquid": {
      "command": "npx",
      "args": ["-y", "hyperliquid-api-mcp"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add hyperliquid -- npx -y hyperliquid-api-mcp
```

### Cursor

Add to `.cursor/mcp.json` (also saved in [`examples/cursor-mcp.json`](./examples/cursor-mcp.json)):

```json
{
  "mcpServers": {
    "hyperliquid": {
      "command": "npx",
      "args": ["-y", "hyperliquid-api-mcp"]
    }
  }
}
```

### VS Code

Add to `.vscode/mcp.json` (also saved in [`examples/vscode-mcp.json`](./examples/vscode-mcp.json)):

```json
{
  "servers": {
    "hyperliquid": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "hyperliquid-api-mcp"]
    }
  }
}
```

### Windsurf

Add the same `mcpServers.hyperliquid` block shown above to your Windsurf `mcp_config.json`.

### Test interactively with MCP Inspector

```bash
npx @modelcontextprotocol/inspector npx -y hyperliquid-api-mcp
```

## Tools reference

All 10 tools return pretty-printed JSON payloads with `network: "mainnet" | "testnet"` and structured `isError: true` responses on failure.

| Tool | Parameters | Description |
| --- | --- | --- |
| `get_all_mids` | `coins?: string[]`, `dex?: string` | Live mid prices across perp and spot markets (optional coin filter or HIP-3 `dex`). |
| `get_order_book` | `coin: string`, `depth?: 1..20` (default `10`), `nSigFigs?: 2 | 3 | 4 | 5` | Live L2 order book snapshot with bids, asks, and exchange timestamp. |
| `get_perp_market_summary` | `coins?: string[]`, `limit?: 1..100` (default `20`), `dex?: string` | Perp metadata and live asset contexts (mark/oracle/mid price, funding, open interest, 24h notional volume), sorted by 24h volume. |
| `get_funding_history` | `coin: string`, `hours?: 1..720` (default `24`) | Historical hourly funding rates for a perpetual market. |
| `get_predicted_fundings` | `coins?: string[]` | Predicted funding rates across venues (defaults to first 25 entries when unfiltered). |
| `get_candles` | `coin: string`, `interval: 1m..1M`, `hours?: 1..2160` (default `24`) | OHLCV candle snapshots supporting `1m`, `3m`, `5m`, `15m`, `30m`, `1h`, `2h`, `4h`, `8h`, `12h`, `1d`, `3d`, `1w`, and `1M`. |
| `get_recent_trades` | `coin: string`, `limit?: 1..100` (default `20`) | Most recent public trades for a coin. |
| `get_account_summary` | `user: 0x...`, `dex?: string` | Public perp margin summary, open positions, and spot balances for any 42-character `0x` EVM address. |
| `get_open_orders` | `user: 0x...`, `dex?: string` | Currently open orders for any public `0x` EVM address. |
| `get_user_fills` | `user: 0x...`, `limit?: 1..100` (default `25`) | Recent public trade fills for any `0x` EVM address. |

## Example prompts

Once connected in Claude Desktop, Cursor, or VS Code, try prompts like:

1. "Show the top 10 Hyperliquid perpetual markets by 24h volume with their current funding rates and open interest." (`get_perp_market_summary`)
2. "Fetch the top 10 bid and ask levels on the Hyperliquid ETH order book and calculate the spread in basis points." (`get_order_book`)
3. "Compare Hyperliquid predicted funding rates for BTC, ETH, SOL, and HYPE against other venues." (`get_predicted_fundings`)
4. "Pull the last 48 hours of hourly BTC funding history and 4h candles on Hyperliquid." (`get_funding_history`, `get_candles`)
5. "Inspect the public perp margin summary and spot balances for `0xdfc24b077bc1425ad1dea75bcb6f8158e10df303`." (`get_account_summary`)

## Testnet mode

Pass `--testnet` in `args` or set `HYPERLIQUID_TESTNET=true` in `env`:

```json
{
  "mcpServers": {
    "hyperliquid-testnet": {
      "command": "npx",
      "args": ["-y", "hyperliquid-api-mcp", "--testnet"]
    }
  }
}
```

## Local development and live smoke test

```bash
git clone https://github.com/harbourlark/hyperliquid-api-mcp.git
cd hyperliquid-api-mcp
npm install
npm run typecheck
npm run build
npm run smoke
```

`npm run smoke` runs [`examples/mcp-client-demo.mjs`](./examples/mcp-client-demo.mjs), which spawns `dist/index.js` over real MCP stdio JSON-RPC using `@modelcontextprotocol/sdk/client`, verifies all 10 tools are listed, and exercises live read-only mainnet queries without any API keys.

## Troubleshooting

- **Server fails to start with syntax or ESM errors**: confirm `node -v` is `v20.0.0` or newer.
- **Invalid JSON-RPC output in an MCP client**: MCP stdio servers reserve `stdout` strictly for JSON-RPC frames. If you fork this repo, log diagnostics only to `stderr` (`console.error`), never `console.log`.
- **`Expected a 42-character 0x EVM address` error**: `get_account_summary`, `get_open_orders`, and `get_user_fills` validate the `user` parameter as `/^0x[a-fA-F0-9]{40}$/`.
- **Empty order book or unknown coin**: Hyperliquid perp symbols use the base coin ticker (for example `BTC`, `ETH`, `SOL`, `HYPE`), not `BTCUSDT`.

## Security

This server is strictly read-only and requires no private keys or API secrets. If you fork or extend it to submit signed exchange actions, always use a dedicated Hyperliquid API/agent wallet with zero withdrawal permissions, grant only the minimum permissions needed for the required capabilities, and enforce strict IP whitelists wherever exchange API keys are used. See [`SECURITY.md`](./SECURITY.md) for details.

## Glama listing

[![hyperliquid-api-mcp MCP server](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp/badges/score.svg)](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp)

The [Glama MCP server listing for hyperliquid-api-mcp](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp) lets you browse the server's 10 tools, check its quality score, and try the server online with [MCP Inspector](https://glama.ai/mcp/inspector) before installing it.

## Related links

- SDK repository: [`sieblyio/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api)
- SDK documentation: [`docs.siebly.com/hyperliquid/`](https://docs.siebly.com/hyperliquid/)
- Glama listing: [glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp)
- Official MCP Registry: [`io.github.harbourlark/hyperliquid-api-mcp`](https://registry.modelcontextprotocol.io/v0/servers?search=harbourlark)
- Full docs portal: [`docs.siebly.com`](https://docs.siebly.com/)
- Siebly sites: [`siebly.io`](https://siebly.io) and [`siebly.com`](https://siebly.com)
- Multi-exchange MCP server (all 10 Siebly SDKs): [`harbourlark/crypto-exchange-mcp-server`](https://github.com/harbourlark/crypto-exchange-mcp-server)

## Licence

MIT
