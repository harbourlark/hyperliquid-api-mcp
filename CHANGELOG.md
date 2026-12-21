# Changelog

All notable changes to `hyperliquid-api-mcp` are documented here.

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
