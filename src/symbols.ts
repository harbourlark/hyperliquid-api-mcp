import type { ResolvedAsset, RestClient } from "@siebly/hyperliquid-api";

/**
 * Symbol resolution and HIP-3 market coverage helpers.
 * Coin names are resolved with the SDK resolveAsset() helper, which accepts
 * letter case variants (btc, kpepe, xyz:nvda) and spot pair names (HYPE/USDC).
 */

export const COIN_HINT =
  "Use a perpetual ticker such as BTC, a spot pair such as PURR/USDC, HYPE/USDC or @107, or a HIP-3 coin such as xyz:AAPL. Letter case is ignored.";

const CACHE_TTL_MS = 60_000;

export type MarketKind = ResolvedAsset["kind"];

export interface ResolvedCoin {
  /** Name Hyperliquid expects in requests, e.g. BTC, @107, PURR/USDC, xyz:NVDA. */
  coin: string;
  kind: MarketKind;
  /** HIP-3 DEX name for HIP-3 markets. */
  dex?: string;
  isDelisted: boolean;
}

interface CacheEntry<T> {
  value: T;
  loadedAt: number;
}

function fresh<T>(entry: CacheEntry<T> | undefined): entry is CacheEntry<T> {
  return entry !== undefined && Date.now() - entry.loadedAt < CACHE_TTL_MS;
}

export function isUnknownAssetError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Unknown Hyperliquid asset");
}

/** Readable message for any rejection, including non-Error objects that String() renders as "[object Object]". */
export function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
      .replace(/\s*Call refreshAssetMetadata\(\) after a new listing\./, "")
      .replace(/\s*Coin names are case-sensitive; try the upper-case symbol\./, "")
      .trim();
  }
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string" && record.message) return record.message;
    const response = record.response;
    if (typeof record.error === "string" && record.error) return record.error;
    if (response && typeof response === "object") {
      const data = (response as Record<string, unknown>).data;
      if (typeof data === "string" && data) return data;
    }
    try {
      return JSON.stringify(error) ?? "Unknown error";
    } catch {
      return "Unknown error";
    }
  }
  return String(error);
}

export class MarketDirectory {
  private dexes: CacheEntry<string[]> | undefined;
  private delisted: CacheEntry<Set<string>> | undefined;
  private hip3Tickers: CacheEntry<Map<string, string[]>> | undefined;

  constructor(private readonly client: RestClient) {}

  /** HIP-3 perp DEX names, cached for 60 seconds. */
  async hip3DexNames(): Promise<string[]> {
    if (!fresh(this.dexes)) {
      const dexes = await this.client.getPerpDexs();
      this.dexes = { value: dexes.flatMap(d => (d ? [d.name] : [])), loadedAt: Date.now() };
    }
    return this.dexes.value;
  }

  /** Validates an optional dex argument, accepting any letter case, and returns the canonical name. */
  async canonicalDex(dex: string | undefined): Promise<string | undefined> {
    if (dex === undefined || dex.trim() === "") return undefined;
    const names = await this.hip3DexNames();
    const match = names.find(n => n.toLowerCase() === dex.trim().toLowerCase());
    if (!match) {
      throw new Error(`Unknown HIP-3 perp DEX "${dex}". Known DEX names: ${names.join(", ")}. Omit dex to cover the default perpetual markets and every HIP-3 DEX.`);
    }
    return match;
  }

  private async loadDelistedAndTickers(): Promise<void> {
    if (fresh(this.delisted) && fresh(this.hip3Tickers)) return;
    const dexNames = await this.hip3DexNames();
    const metas = await Promise.all([
      this.client.getPerpMetadata(),
      ...dexNames.map(dex => this.client.getPerpMetadata({ dex }))
    ]);
    const delisted = new Set<string>();
    const tickers = new Map<string, string[]>();
    metas.forEach((meta, i) => {
      for (const asset of meta.universe) {
        if (asset.isDelisted) delisted.add(asset.name);
        if (i > 0 && !asset.isDelisted) {
          const ticker = asset.name.slice(asset.name.indexOf(":") + 1).toUpperCase();
          const list = tickers.get(ticker) ?? [];
          list.push(asset.name);
          tickers.set(ticker, list);
        }
      }
    });
    const loadedAt = Date.now();
    this.delisted = { value: delisted, loadedAt };
    this.hip3Tickers = { value: tickers, loadedAt };
  }

  async delistedMarkets(): Promise<Set<string>> {
    await this.loadDelistedAndTickers();
    return this.delisted!.value;
  }

  /** Active HIP-3 markets whose bare ticker matches, e.g. NVDA -> [xyz:NVDA, io:NVDA]. */
  async hip3MarketsForTicker(ticker: string): Promise<string[]> {
    await this.loadDelistedAndTickers();
    return this.hip3Tickers!.value.get(ticker.trim().toUpperCase()) ?? [];
  }

  /**
   * Resolves a coin through the SDK resolveAsset() helper.
   * Throws a readable error for unknown coins, and for a bare HIP-3 ticker such as
   * NVDA it names the full HIP-3 markets that use it.
   */
  async resolveCoin(input: string): Promise<ResolvedCoin> {
    const coin = input.trim();
    let asset: ResolvedAsset;
    try {
      asset = await this.client.resolveAsset(coin);
    } catch (err) {
      if (!isUnknownAssetError(err)) throw err;
      throw new Error(await this.unknownCoinMessage(coin));
    }
    const delisted = asset.kind === "perp" || asset.kind === "hip3" ? await this.delistedMarkets() : new Set<string>();
    const dex = asset.kind === "hip3" ? asset.canonicalName.slice(0, asset.canonicalName.indexOf(":")) : undefined;
    return {
      coin: asset.canonicalName,
      kind: asset.kind,
      ...(dex ? { dex } : {}),
      isDelisted: delisted.has(asset.canonicalName)
    };
  }

  private async unknownCoinMessage(coin: string): Promise<string> {
    if (!coin.includes(":") && !coin.includes("/")) {
      const hip3 = await this.hip3MarketsForTicker(coin);
      if (hip3.length > 0) {
        return `"${coin}" is a HIP-3 ticker. Use the full HIP-3 name: ${hip3.join(" or ")}.`;
      }
    }
    const dexPrefix = coin.includes(":") ? coin.slice(0, coin.indexOf(":")) : undefined;
    if (dexPrefix) {
      const names = await this.hip3DexNames();
      if (!names.some(n => n.toLowerCase() === dexPrefix.toLowerCase())) {
        return `Unknown HIP-3 perp DEX "${dexPrefix}" in coin "${coin}". Known DEX names: ${names.join(", ")}.`;
      }
    }
    return `Unknown Hyperliquid coin "${coin}". ${COIN_HINT}`;
  }
}

export function delistedMessage(coin: string): string {
  return `"${coin}" is a delisted Hyperliquid perpetual market, so it has no live order book, trades or candles.`;
}

/** True when an L2 book has no levels on either side. */
export function isEmptyBook(book: { levels: readonly [readonly unknown[], readonly unknown[]] } | null | undefined): boolean {
  if (!book) return true;
  return book.levels[0].length === 0 && book.levels[1].length === 0;
}
