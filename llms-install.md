# Installing hyperliquid-api-mcp

This guide is written for AI coding agents (Cline, Cursor, Claude Code, Windsurf, VS Code Copilot) setting up the **Hyperliquid API MCP Server** (`hyperliquid-api-mcp`).

- Repository: https://github.com/harbourlark/hyperliquid-api-mcp
- npm package: `hyperliquid-api-mcp` (Official MCP Registry: `io.github.harbourlark/hyperliquid-api-mcp`)
- Powered by: [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api) ([Hyperliquid docs](https://docs.siebly.com/hyperliquid/) | [siebly.io](https://siebly.io/sdk/hyperliquid/javascript) | [siebly.com](https://siebly.com/sdk/hyperliquid/))

## Prerequisites

- Node.js 20.0.0 or newer (`node -v`).
- No API keys, private keys, or environment secrets are required. This server is strictly read-only and queries public Hyperliquid mainnet (or testnet) endpoints through `@siebly/hyperliquid-api`.

## Recommended installation (npx, no local clone needed)

Add the following entry to the user's MCP client configuration file (for example Cline's `cline_mcp_settings.json`, Claude Desktop's `claude_desktop_config.json`, Cursor's `.cursor/mcp.json`, or Windsurf's `mcp_config.json`):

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

### Optional: Hyperliquid testnet mode

To query Hyperliquid testnet instead of mainnet, pass `--testnet` or set `HYPERLIQUID_TESTNET=true`:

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

## Alternative: local source installation

```bash
git clone https://github.com/harbourlark/hyperliquid-api-mcp.git
cd hyperliquid-api-mcp
npm install
npm run build
```

Then configure the MCP client with:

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

## Available tools (35 read-only tools)

1. `get_all_mids` (optional `coins`, optional HIP-3 `dex`)
2. `get_order_book` (`coin`, optional `depth` 1..20, optional `nSigFigs`)
3. `get_perp_market_summary` (optional `coins`, optional `limit`, optional `dex`)
4. `get_funding_history` (`coin`, optional `hours`)
5. `get_predicted_fundings` (optional `coins`)
6. `get_candles` (`coin`, `interval`, optional `hours`)
7. `get_recent_trades` (`coin`, optional `limit`)
8. `get_account_summary` (42-char `0x` `user` address, optional `dex`)
9. `get_open_orders` (42-char `0x` `user` address, optional `dex`)
10. `get_user_fills` (42-char `0x` `user` address, optional `limit`)
11. `get_portfolio` (`user`, optional `period`, optional `maxPoints`)
12. `get_account_history` (`user`, `kind`: `fills`, `funding` or `ledger`, optional time range and filters)
13. `estimate_order_slippage` (`coin`, `side`, `size` or `notionalUsd`)
14. `get_top_funding_rates` (optional `limit`, volume and open interest filters, optional `dex`)
15. `get_order_book_imbalance` (`coin`, optional `depth`, optional `bandBps`)
16. `get_spot_markets` (optional `search`, `quote`, `limit`, `offset`)
17. `get_vault_details` (`vaultAddress`, optional `user`, `followersLimit`)
18. `get_vaults_and_staking` (`user`, optional `limit`)
19. `get_subaccounts` (`user`, optional `limit`, `offset`)
20. `get_prediction_markets` (optional `search`, `venue`, `question`, `limit`, `offset`)
21. `get_prediction_market_details` (`outcome`, optional `depth`)
22. `get_prediction_market_account` (`user`, optional `limit`, `offset`)
23. `get_twap_history` (`user`, optional `coin`, `limit`, `offset`)
24. `get_order_history` (`user`, optional `coin`, `status`, `side`, `limit`, `offset`)
25. `get_order_details` (`user`, `orderId`)
26. `get_token_details` (`token`)
27. `get_lending` (optional `token`, `user`, `interestDays`)
28. `compare_candles` (`coins`, optional `interval`, optional `hours`)
29. `get_validators` (all optional: `search`, `user`, `status`, `period`, `sort`, `maxCommissionPct`, `limit`, `offset`)
30. `get_technical_indicators` (`coins`, optional `intervals`, optional `history`)
31. `watch_live_markets` (`coins`, optional `durationSeconds`, `channels`, `interval`, `minTradeNotional`, `limit`)
32. `get_market_specifications` (`markets`, optional `priceRounding`, `sizeRounding`)
33. `get_account_access` (`user`, optional `wallet`, optional `expiryWarningDays`)
34. `search_markets` (optional `query`, `category`, `dexs`, `minVolume`, `includeDelisted`, `sort`, `limit`, `offset`, `includeDescriptions`)
35. `get_perp_dexs` (optional `dex`, `limit`, `marketLimit`)
36. `watch_live_accounts` (`users`, optional `durationSeconds`, `channels`, `coins`, `dexs`, `limit`, `stopOnActivity`, `includeInitialData`)
37. `analyse_position_risk` (`users`, optional `dexs`, `scenarios`, `liquidationWarningPct`, `coins`, `sort`, `limit`, `offset`)
38. `get_volume_profile` (`coins`, optional `interval`, `hours`, `endTime`, `bins`, `valueAreaPct`)
39. `get_fibonacci_retracement` (`coins`, optional `intervals`, `count`, `pivot`, `direction`, `endTime`, `from`, `to`)
40. `get_rsi_divergence` (`coins`, optional `intervals`, `count`, `period`, `pivot`, `source`, `types`, `minChange`, `endTime`, `limit`, `includeSeries`)
41. `get_golden_cross` (`coins`, optional `intervals`, `count`, `fast`, `slow`, `average`, `endTime`, `limit`, `includeSeries`)
42. `get_macd` (`coins`, optional `intervals`, `count`, `fast`, `slow`, `signal`, `pivot`, `endTime`, `limit`, `includeSeries`)
43. `get_support_resistance` (`coins`, optional `intervals`, `count`, `pivot`, `tolerance`, `endTime`, `limit`, `maxZones`, `includeSeries`)
44. `get_order_blocks` (`coins`, optional `intervals`, `count`, `structure`, `displacement`, `endTime`, `limit`, `maxZones`, `includeSeries`)
45. `get_fair_value_gaps` (`coins`, optional `intervals`, `count`, `minSize`, `endTime`, `limit`, `maxZones`, `includeSeries`)
46. `get_head_and_shoulders` (`coins`, optional `intervals`, `count`, `shoulderTolerance`, `endTime`, `limit`, `maxPatterns`, `includeSeries`)
47. `get_trend_lines` (`coins`, optional `intervals`, `count`, `tolerance`, `endTime`, `limit`, `maxPatterns`, `includeSeries`)
48. `get_trading_capacity` (`user`, optional `coins`, `orders`)

## Verification

1. Call `get_all_mids` with `{ "coins": ["BTC", "ETH", "HYPE"] }` and confirm a JSON payload returns with `network: "mainnet"` (or `"testnet"`).
2. For local clones, run `npm run typecheck && npm run smoke` to exercise all 34 tools over live MCP stdio JSON-RPC.

## Security note

This server never signs transactions or holds secrets. If you fork or extend it to submit signed exchange actions, always use a dedicated Hyperliquid API/agent wallet with zero withdrawal permissions, grant only the minimum permissions needed for the required capabilities, and enforce strict IP whitelists wherever exchange API keys are used.

## Multi-exchange companion

For cross-exchange market data across all 10 active Siebly SDKs (Hyperliquid, Binance, Bybit, OKX, Bitget, KuCoin, Gate.io, Coinbase, Kraken, and HTX), install [`crypto-exchange-mcp-server`](https://github.com/harbourlark/crypto-exchange-mcp-server).
