# Contributing

Contributions that keep `hyperliquid-api-mcp` clean, minimal, and reliable are welcome.

## Development setup

Requires Node.js 20+.

```bash
npm install
npm run typecheck
npm run build
npm run smoke
```

## Guidelines

- Keep all exchange transport inside `@siebly/hyperliquid-api`. Do not hardcode Hyperliquid REST or WebSocket URLs or add raw `fetch` calls.
- Reuse exported types from `@siebly/hyperliquid-api` and avoid `as unknown as` casts.
- Validate all MCP tool arguments with Zod and return structured `isError: true` responses on errors.
- Keep `stdout` clean for MCP JSON-RPC frames; log diagnostics only to `stderr`.
- Run `npm run typecheck && npm run build && npm run smoke` before opening a pull request.
