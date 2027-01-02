# Changelog

All notable changes to `hyperliquid-api-mcp` are documented here.

## Unreleased

- Added read-only `get_market_structure` tool for detecting BOS, CHoCH and liquidity sweeps across Hyperliquid perpetual, Spot and HIP-3 markets and multiple timeframes.

- Added read-only `get_adx` tool for comparing ADX trend strength and direction across Hyperliquid perpetual, Spot and HIP-3 markets and multiple timeframes.

- Added read-only `get_trading_capacity` tool for account buy and sell capacity across Hyperliquid perpetual and HIP-3 markets, with order previews.

- Added read-only `get_support_resistance` tool for support and resistance zones, breakouts, retests and classic pivot points across multiple markets and timeframes.

- Added read-only `get_trend_lines` tool for rising and falling trend lines, channels, breakouts and retests across multiple markets and timeframes.

- Added read-only `get_head_and_shoulders` tool for head and shoulders and inverse patterns, neckline breakouts and retests across multiple markets and timeframes.

- Added read-only `get_fair_value_gaps` tool for bullish and bearish fair value gaps, fills and inverse fair value gaps across multiple markets and timeframes.

- Added read-only `get_order_blocks` tool for bullish and bearish order blocks, retests and breaker blocks across multiple markets and timeframes.

- Added read-only `get_macd` tool for MACD crossovers, histograms and divergence across multiple markets and timeframes.

- Added read-only `get_golden_cross` tool for detecting moving average crossovers across multiple markets and timeframes.

- Added read-only `get_rsi_divergence` tool for regular and hidden RSI divergence across multiple markets and timeframes.

- Added read-only `get_fibonacci_retracement` tool for Fibonacci retracements and extensions across multiple markets and timeframes.

- Added read-only `get_volume_profile` tool for estimated candle-based volume profiles, point of control, value areas and VWAP across up to 5 markets and historical periods.

- Added read-only `analyse_position_risk` tool for exposure, maintenance margin, liquidation distance, protective order coverage, funding estimates and custom price-change scenarios across the default and HIP-3 DEXs.

- Added read-only `watch_live_accounts` tool for monitoring up to five public accounts over WebSocket, with position, fill, order, Spot balance, funding, ledger and TWAP updates.

- Added read-only `get_perp_dexs` tool for perpetual DEX deployers, collateral tokens, open interest limits and net deposits.

- Added read-only `search_markets` tool for discovering perpetual markets by name, keyword and category across the default DEX and HIP-3 DEXs.

- Added read-only `get_account_access` tool for account roles, request limits, API wallet expiry and multisig configuration.

- Added read-only `get_market_specifications` tool for market precision, margin tiers, open interest caps and exact decimal order previews.

- Added read-only `watch_live_markets` tool for bounded WebSocket captures of trades, quotes, order books, market context and candles across up to five markets.

- Added read-only `get_technical_indicators` tool for multi-timeframe RSI, MACD, moving averages, Bollinger Bands, ATR and relative volume.

- Added read-only `get_validators` tool for comparing Hyperliquid validators and matching public staking delegations.

- Added read-only `compare_candles` tool for comparing closed candles across multiple markets.

- Added read-only `get_order_history`, `get_order_details`, `get_token_details` and `get_lending` tools.

- Added read-only `get_prediction_markets`, `get_prediction_market_details`, `get_prediction_market_account` and `get_twap_history` tools.

- Added read-only `get_spot_markets`, `get_vault_details`, `get_vaults_and_staking` and `get_subaccounts` tools for Spot discovery, vaults, HYPE staking and subaccounts across all perpetual DEXs.

- Added `get_portfolio` for portfolio value, PnL and trading volume by period, with optional sampled history.
- Added `get_account_history` for paginated historical fills, funding payments and ledger events, with date ranges, filters and summaries.
- `get_funding_history` now paginates through the entire requested window and removes duplicate entries, fixing missing recent data on requests longer than 500 hours.
- Coin arguments and `coins` filters now resolve through the SDK `resolveAsset()` helper, so spot pair names such as `HYPE/USDC` match their `@index` key in `get_all_mids` and letter case variants such as `hype/usdc` and `xyz:nvda` resolve everywhere.
- `get_all_mids`, `get_perp_market_summary` and `get_top_funding_rates` cover the default perpetual DEX and every HIP-3 DEX when `dex` is omitted; `dex` limits the response to one HIP-3 DEX and accepts any letter case.
- `get_account_summary` and `get_open_orders` include HIP-3 positions and open orders when `dex` is omitted (`hip3` object and `countByDex`).
- Delisted perpetuals return a clear delisted error on order book, candle, trade, slippage and imbalance tools instead of empty books.
- Outcome markets on `get_funding_history` return a clear message instead of HTTP 500. Bare HIP-3 tickers such as `NVDA` name the full HIP-3 markets, and unknown HIP-3 DEX prefixes list the known DEX names.
- Order book, candle, recent trade, slippage and imbalance responses include `market` (perp, spot, hip3 or outcome).
- Added `examples/hip3-and-symbols.ts`, `tsconfig.examples.json`, `npm run typecheck:examples` and `npm run example:hip3-and-symbols`, plus offline tests for symbol resolution and error formatting.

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
