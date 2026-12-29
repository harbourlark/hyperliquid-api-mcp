# Hyperliquid API MCP Extension

This Gemini CLI extension connects the `hyperliquid` MCP server (`hyperliquid-api-mcp@1.1.0`), a strictly read-only TypeScript MCP server built on `@siebly/hyperliquid-api`.

## Capabilities

- Live Hyperliquid perpetual and spot market snapshots, mid prices, and metadata
- L2 order book depth, spread analysis, and order slippage estimates
- Historical OHLCV candles, funding rate history, predicted fundings, and recent trades
- Public `0x` wallet clearinghouse state, open positions, open orders, portfolio history, fills, funding payments and ledger events

## Safety

- Strictly read-only public market and account data. No private keys, signing, or order execution.
- If you build an authenticated application on `@siebly/hyperliquid-api`, keep signing keys and API credentials server-side with strict IP whitelists and minimum required permissions.

## Documentation

- Hyperliquid TypeScript SDK docs: https://docs.siebly.com/hyperliquid/
- Full Siebly SDK docs: https://docs.siebly.com/
- Siebly: https://siebly.io
