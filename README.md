# hyperliquid-api-mcp

[![npm version](https://img.shields.io/npm/v/hyperliquid-api-mcp.svg)](https://www.npmjs.com/package/hyperliquid-api-mcp)
[![CI](https://github.com/harbourlark/hyperliquid-api-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/harbourlark/hyperliquid-api-mcp/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-blue.svg)](https://github.com/harbourlark/hyperliquid-api-mcp/blob/main/package.json)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)
[![hyperliquid-api-mcp MCP server](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp/badges/score.svg)](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.harbourlark%2Fhyperliquid--api--mcp-1f6feb)](https://registry.modelcontextprotocol.io/v0/servers?search=harbourlark)

A lightweight, strictly read-only Model Context Protocol (MCP) server for querying live Hyperliquid perpetual and spot market data, L2 order books, funding rates, OHLCV candles, recent trades, and public `0x` account state from Claude Desktop, Claude Code, OpenAI Codex CLI, Gemini CLI, OpenCode, Cursor, Windsurf, VS Code, or any MCP-compatible client.

Built in TypeScript on top of [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api) ([Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/), [Siebly overview](https://siebly.io/sdk/hyperliquid/javascript), [siebly.com](https://siebly.com)) and `@modelcontextprotocol/sdk`.

Need cross-exchange market data beyond Hyperliquid? See the companion multi-exchange MCP server [`crypto-exchange-mcp-server`](https://github.com/harbourlark/crypto-exchange-mcp-server), which covers all 10 active [Siebly](https://siebly.com) TypeScript SDKs (`@siebly/hyperliquid-api`, `binance`, `bybit-api`, `okx-api`, `bitget-api`, `kucoin-api`, `gateio-api`, `coinbase-api`, `@siebly/kraken-api`, and `@siebly/htx-api`).

## Why use this server

- **Zero API keys required**: connects to Hyperliquid public mainnet or testnet endpoints through `@siebly/hyperliquid-api` with no wallet private keys or secrets.
- **13 focused, typed tools**: Zod-validated inputs for mids, L2 books, perp contexts, funding history, cross-venue predicted funding, candles, trades, public `0x` account inspection, order slippage estimates, funding rate screening, and order book imbalance.
- **HIP-3 `dex` support**: optional `dex` parameter on `get_all_mids`, `get_perp_market_summary`, `get_account_summary`, and `get_open_orders`.
- **Built-in market analysis**: estimate market order slippage from the live L2 book, screen the highest positive and most negative funding rates, and measure bid versus ask liquidity.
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

### OpenAI Codex CLI

```bash
codex mcp add hyperliquid -- npx -y hyperliquid-api-mcp
```

### Gemini CLI

Install directly as a Gemini CLI extension:

```bash
gemini extensions install https://github.com/harbourlark/hyperliquid-api-mcp
```

Or add manually to `~/.gemini/settings.json`:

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

### OpenCode

Add to `opencode.json`:

```json
{
  "mcp": {
    "hyperliquid": {
      "type": "local",
      "command": ["npx", "-y", "hyperliquid-api-mcp"]
    }
  }
}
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

### Zed

Add the server under `context_servers` in your Zed `settings.json` (or via **Settings > AI > MCP Servers > Add Local Server**):

```json
{
  "context_servers": {
    "hyperliquid": {
      "command": "npx",
      "args": ["-y", "hyperliquid-api-mcp"],
      "env": {}
    }
  }
}
```

### Test interactively with MCP Inspector

```bash
npx @modelcontextprotocol/inspector npx -y hyperliquid-api-mcp
```

## Tools reference

All 13 tools return pretty-printed JSON payloads with `network: "mainnet" | "testnet"` and structured `isError: true` responses on failure.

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
| `estimate_order_slippage` | `coin: string`, `side: buy \| sell`, `size?: number` or `notionalUsd?: number`, `nSigFigs?: 2 \| 3 \| 4 \| 5` | Walks the live L2 book to estimate VWAP fill price, best bid and ask, spread in bps, slippage versus mid in bps, price impact versus the best price, levels walked, and base tier maker and taker fees. |
| `get_top_funding_rates` | `limit?: 1..50` (default `10`), `minDayNotionalVolumeUsd?: number`, `minOpenInterestUsd?: number`, `dex?: string` | Highest positive and most negative live hourly and annualised funding rates, with mark price, open interest, and 24h notional volume. |
| `get_order_book_imbalance` | `coin: string`, `depth?: 1..20` (default `10`), `bandBps?: number`, `nSigFigs?: 2 \| 3 \| 4 \| 5` | Resting bid and ask depth in coin units and USD, imbalance ratio from -1 to 1, spread in bps, and optional imbalance within a price band around the mid. |

## Market analysis tools (v1.1.0)

Version 1.1.0 adds three read-only analysis tools built on the same live Hyperliquid data from [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api).

### `estimate_order_slippage`

Walks the live L2 order book (asks for a buy, bids for a sell) for a size in coin units or a USD notional, and reports the volume weighted average fill price. `estimatedSlippageBps` compares the VWAP with the mid price, and `priceImpactBps` compares it with the best price on the side being taken. Fees use Hyperliquid base tier perpetual rates (taker 0.045%, maker 0.015%). When an order is larger than the visible 20 levels, `fullyFilled` is `false` and the unfilled remainder is reported.

Example: buy `250000` USD of `BTC`.

```json
{
  "network": "mainnet",
  "time": 1797859105542,
  "coin": "BTC",
  "side": "buy",
  "requestedSize": null,
  "requestedNotionalUsd": 250000,
  "filledSize": 5.5508366,
  "filledNotionalUsd": 250000,
  "fullyFilled": true,
  "unfilledSize": null,
  "unfilledNotionalUsd": 0,
  "bestBid": 45032,
  "bestAsk": 45033,
  "midPrice": 45032.5,
  "spreadBps": 0.222,
  "vwapFillPrice": 45038.25606828,
  "worstFillPrice": 45040,
  "estimatedSlippageBps": 1.278,
  "priceImpactBps": 1.167,
  "levelsWalked": 8,
  "fills": [
    {
      "px": 45033,
      "size": 0.15962,
      "notionalUsd": 7188.17
    },
    {
      "px": 45034,
      "size": 0.19985,
      "notionalUsd": 9000.04
    },
    {
      "px": 45035,
      "size": 0.558,
      "notionalUsd": 25129.53
    },
    "..."
  ],
  "estimatedTakerFeeUsd": 112.5,
  "estimatedMakerFeeUsd": 37.5,
  "feeBasis": "Hyperliquid base tier perpetual fees: taker 0.045%, maker 0.015%",
  "visibleDepthSize": 6.92782,
  "visibleDepthNotionalUsd": 312019.33,
  "note": "Hyperliquid L2 snapshots return up to 20 levels per side, so very large orders may exceed visible depth."
}
```

Example: sell `500` `ETH`.

```json
{
  "network": "mainnet",
  "time": 1797859106079,
  "coin": "ETH",
  "side": "sell",
  "requestedSize": 500,
  "requestedNotionalUsd": null,
  "filledSize": 500,
  "filledNotionalUsd": 742063.01,
  "fullyFilled": true,
  "unfilledSize": 0,
  "unfilledNotionalUsd": null,
  "bestBid": 1484.3,
  "bestAsk": 1484.4,
  "midPrice": 1484.35,
  "spreadBps": 0.674,
  "vwapFillPrice": 1484.1260275,
  "worstFillPrice": 1484.1,
  "estimatedSlippageBps": 1.509,
  "priceImpactBps": 1.172,
  "levelsWalked": 3,
  "fills": [
    {
      "px": 1484.3,
      "size": 45.6381,
      "notionalUsd": 67740.63
    },
    {
      "px": 1484.2,
      "size": 38.8613,
      "notionalUsd": 57677.94
    },
    {
      "px": 1484.1,
      "size": 415.5006,
      "notionalUsd": 616644.44
    }
  ],
  "estimatedTakerFeeUsd": 333.9284,
  "estimatedMakerFeeUsd": 111.3095,
  "feeBasis": "Hyperliquid base tier perpetual fees: taker 0.045%, maker 0.015%",
  "visibleDepthSize": 863.5602,
  "visibleDepthNotionalUsd": 1281622.71,
  "note": "Hyperliquid L2 snapshots return up to 20 levels per side, so very large orders may exceed visible depth."
}
```

### `get_top_funding_rates`

Screens live perpetual asset contexts and ranks markets by current hourly funding. Positive rates mean shorts receive funding, and negative rates mean longs receive funding. Annualised rates are the hourly rate multiplied by 24 x 365. Use `minDayNotionalVolumeUsd` or `minOpenInterestUsd` to focus on liquid markets, and `dex` for a HIP-3 perp DEX.

Example: top `5` markets with at least `1000000` USD of 24h volume (first three rows of each list shown).

```json
{
  "network": "mainnet",
  "dex": null,
  "filters": {
    "limit": 5,
    "minDayNotionalVolumeUsd": 1000000,
    "minOpenInterestUsd": 0
  },
  "annualisation": "hourly rate x 24 x 365",
  "marketsScreened": 54,
  "highestPositive": [
    {
      "coin": "USELESS",
      "fundingRateHourly": 0.0001218766,
      "fundingRateHourlyPct": 0.012188,
      "fundingRateAnnualisedPct": 106.764,
      "markPx": 0.11952,
      "openInterest": 43976364,
      "openInterestUsd": 5256055.03,
      "dayNotionalVolumeUsd": 3595748.57,
      "premium": 0.0005782284,
      "carrySide": "short receives funding"
    },
    {
      "coin": "BTC",
      "fundingRateHourly": 1.25e-05,
      "fundingRateHourlyPct": 0.00125,
      "fundingRateAnnualisedPct": 10.95,
      "markPx": 45031,
      "openInterest": 45188.26076,
      "openInterestUsd": 2034872570.28,
      "dayNotionalVolumeUsd": 3007625992.18,
      "premium": -0.0003551688,
      "carrySide": "short receives funding"
    },
    {
      "coin": "BNB",
      "fundingRateHourly": 1.25e-05,
      "fundingRateHourlyPct": 0.00125,
      "fundingRateAnnualisedPct": 10.95,
      "markPx": 438.69,
      "openInterest": 43362.338,
      "openInterestUsd": 19022624.06,
      "dayNotionalVolumeUsd": 4369392.86,
      "premium": -0.0004374393,
      "carrySide": "short receives funding"
    }
  ],
  "mostNegative": [
    {
      "coin": "INIT",
      "fundingRateHourly": -0.005,
      "fundingRateHourlyPct": -0.5,
      "fundingRateAnnualisedPct": -4380,
      "markPx": 0.21985,
      "openInterest": 13376998,
      "openInterestUsd": 2940933.01,
      "dayNotionalVolumeUsd": 8826242.28,
      "premium": -0.0497876065,
      "carrySide": "long receives funding"
    },
    {
      "coin": "TRUMP",
      "fundingRateHourly": -0.0001177049,
      "fundingRateHourlyPct": -0.01177,
      "fundingRateAnnualisedPct": -103.109,
      "markPx": 0.73612,
      "openInterest": 11982755.4,
      "openInterestUsd": 8820745.91,
      "dayNotionalVolumeUsd": 2187090.93,
      "premium": -0.0021016949,
      "carrySide": "long receives funding"
    },
    {
      "coin": "ZK",
      "fundingRateHourly": -9.17663e-05,
      "fundingRateHourlyPct": -0.009177,
      "fundingRateAnnualisedPct": -80.387,
      "markPx": 0.006058,
      "openInterest": 88357942,
      "openInterestUsd": 535272.41,
      "dayNotionalVolumeUsd": 1511154.7,
      "premium": -0.0004942339,
      "carrySide": "long receives funding"
    }
  ]
}
```

### `get_order_book_imbalance`

Sums resting bid and ask liquidity across the chosen depth and returns `imbalance = (bidUsd - askUsd) / (bidUsd + askUsd)`, where values above `0.1` are labelled `bid heavy`, below `-0.1` `ask heavy`, and otherwise `balanced`. Pass `bandBps` for a second reading limited to prices within that many basis points of the mid.

Example: `BTC`, `10` levels per side, with a `5` bps band.

```json
{
  "network": "mainnet",
  "coin": "BTC",
  "time": 1797859107151,
  "depth": 10,
  "bestBid": 45032,
  "bestAsk": 45033,
  "midPrice": 45032.5,
  "spread": 1,
  "spreadBps": 0.222,
  "bids": {
    "levels": 10,
    "size": 21.30437,
    "notionalUsd": 959295.61,
    "orders": 107
  },
  "asks": {
    "levels": 10,
    "size": 23.55861,
    "notionalUsd": 1061049.85,
    "orders": 77
  },
  "imbalance": -0.0504,
  "bidSharePct": 47.48,
  "pressure": "balanced",
  "band": {
    "bandBps": 5,
    "lowerPrice": 45009.98375,
    "upperPrice": 45055.01625,
    "bids": {
      "levels": 20,
      "size": 55.37909,
      "notionalUsd": 2493254.88,
      "orders": 239
    },
    "asks": {
      "levels": 20,
      "size": 66.16338,
      "notionalUsd": 2980298.6,
      "orders": 194
    },
    "imbalance": -0.089
  }
}
```

Example output above comes from live Hyperliquid mainnet snapshots and changes with the market.

## Example prompts

Once connected in Claude Desktop, Cursor, or VS Code, try prompts like:

1. "Show the top 10 Hyperliquid perpetual markets by 24h volume with their current funding rates and open interest." (`get_perp_market_summary`)
2. "Fetch the top 10 bid and ask levels on the Hyperliquid ETH order book and calculate the spread in basis points." (`get_order_book`)
3. "Compare Hyperliquid predicted funding rates for BTC, ETH, SOL, and HYPE against other venues." (`get_predicted_fundings`)
4. "Pull the last 48 hours of hourly BTC funding history and 4h candles on Hyperliquid." (`get_funding_history`, `get_candles`)
5. "Inspect the public perp margin summary and spot balances for `0xdfc24b077bc1425ad1dea75bcb6f8158e10df303`." (`get_account_summary`)
6. "Estimate the slippage and fees for buying 250,000 USD of BTC on Hyperliquid right now." (`estimate_order_slippage`)
7. "Which Hyperliquid perpetual markets have the highest positive and most negative funding rates among markets with over 1 million USD daily volume?" (`get_top_funding_rates`)
8. "Is the Hyperliquid BTC order book bid heavy or ask heavy within 5 bps of the mid?" (`get_order_book_imbalance`)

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

`npm run smoke` runs [`examples/mcp-client-demo.mjs`](./examples/mcp-client-demo.mjs), which spawns `dist/index.js` over real MCP stdio JSON-RPC using `@modelcontextprotocol/sdk/client`, checks that all 13 tools are listed, and exercises live read-only mainnet queries without any API keys.

## Troubleshooting

- **Server fails to start with syntax or ESM errors**: confirm `node -v` is `v20.0.0` or newer.
- **Invalid JSON-RPC output in an MCP client**: MCP stdio servers reserve `stdout` strictly for JSON-RPC frames. If you fork this repo, log diagnostics only to `stderr` (`console.error`), never `console.log`.
- **`Expected a 42-character 0x EVM address` error**: `get_account_summary`, `get_open_orders`, and `get_user_fills` validate the `user` parameter as `/^0x[a-fA-F0-9]{40}$/`.
- **Empty order book or unknown coin**: Hyperliquid perp symbols use the base coin ticker (for example `BTC`, `ETH`, `SOL`, `HYPE`), not `BTCUSDT`.

## Security

This server is strictly read-only and requires no private keys or API secrets. If you fork or extend it to submit signed exchange actions, always use a dedicated Hyperliquid API/agent wallet with zero withdrawal permissions, grant only the minimum permissions needed for the required capabilities, and enforce strict IP whitelists wherever exchange API keys are used. See [`SECURITY.md`](./SECURITY.md) for details.

## Glama listing

[![hyperliquid-api-mcp MCP server](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp/badges/score.svg)](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp)

The [Glama MCP server listing for hyperliquid-api-mcp](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp) lets you browse the server's 13 tools, check its quality score, and try the server online with [MCP Inspector](https://glama.ai/mcp/inspector) before installing it.

## Related links

- SDK repository: [`sieblyio/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api)
- Hyperliquid API SDK documentation: [`docs.siebly.com/hyperliquid/`](https://docs.siebly.com/hyperliquid/)
- Glama listing: [glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp](https://glama.ai/mcp/servers/harbourlark/hyperliquid-api-mcp)
- Official MCP Registry: [`io.github.harbourlark/hyperliquid-api-mcp`](https://registry.modelcontextprotocol.io/v0/servers?search=harbourlark)
- Full docs portal: [`docs.siebly.com`](https://docs.siebly.com/)
- Siebly sites: [`siebly.io`](https://siebly.io) and [`siebly.com`](https://siebly.com)
- Multi-exchange MCP server (all 10 Siebly SDKs): [`harbourlark/crypto-exchange-mcp-server`](https://github.com/harbourlark/crypto-exchange-mcp-server)

## Licence

MIT
