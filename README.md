# hyperliquid-api-mcp

A lightweight, read-only Model Context Protocol (MCP) server for querying live Hyperliquid market data, L2 order books, funding rates, OHLCV candles, recent trades, and public account state from Claude Desktop, Cursor, Windsurf, or any MCP-compatible client.

Built in TypeScript on top of [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api) ([docs](https://docs.siebly.com/hyperliquid/), [Siebly](https://siebly.io)) and `@modelcontextprotocol/sdk`.

## Tools included

| Tool | Description |
| --- | --- |
| `get_all_mids` | Live mid prices across perp and spot markets (with optional coin filter or HIP-3 `dex`) |
| `get_order_book` | Live L2 order book snapshot (up to 20 levels per side, optional `nSigFigs`) |
| `get_perp_market_summary` | Perp metadata and live asset contexts (mark/oracle price, funding, open interest, 24h volume) |
| `get_funding_history` | Historical hourly funding rates for a coin |
| `get_predicted_fundings` | Predicted funding rates across venues |
| `get_candles` | OHLCV candle snapshots (`1m` through `1M`) |
| `get_recent_trades` | Recent public trades for a coin |
| `get_account_summary` | Public perp margin summary, open positions, and spot balances for any `0x` address |
| `get_open_orders` | Current open orders for any `0x` address |
| `get_user_fills` | Recent fills for any `0x` address |

## Install from npm

Requires Node.js 20+. No clone needed: MCP clients can start the server with `npx`.

```bash
npx -y hyperliquid-api-mcp
```

Paste this into Claude Desktop (`claude_desktop_config.json`) or Cursor (`.cursor/mcp.json`):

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

Or install it globally and point your client at the `hyperliquid-api-mcp` command:

```bash
npm install -g hyperliquid-api-mcp
```

## Setup

Requires Node.js 20+.

```bash
git clone https://github.com/harbourlark/hyperliquid-api-mcp.git
cd hyperliquid-api-mcp
npm install
npm run build
```

## Client configuration

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "hyperliquid": {
      "command": "node",
      "args": ["/absolute/path/to/hyperliquid-api-mcp/dist/index.js"]
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "hyperliquid": {
      "command": "node",
      "args": ["/absolute/path/to/hyperliquid-api-mcp/dist/index.js"]
    }
  }
}
```

### Testnet mode

Pass `--testnet` in `args` or set `HYPERLIQUID_TESTNET=true` in `env`.

## Security

This server is strictly read-only and requires no private keys or API secrets. If you fork or extend it to submit signed exchange actions, always use a dedicated Hyperliquid API wallet with zero withdrawal permissions, minimum required privileges, and strict IP allowlists where applicable.

## Licence

MIT
